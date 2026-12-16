import test from 'node:test';
import assert from 'node:assert/strict';
import{exportSpecctra,importSpecctraSession,parseSExpression}from '../pcb-specctra.mjs';
import{assessRoute}from '../pcb-route-repair.mjs';
const fixture=()=>({pads:[{k:'A:1',ref:'A',num:'1',net:'DATA',x:40,y:80,hw:16,hh:16,shape:'RECT',ang:0,layer:1},{k:'B:1',ref:'B',num:'1',net:'DATA',x:180,y:80,hw:16,hh:16,shape:'RECT',ang:0,layer:2},{k:'C:1',ref:'C',num:'1',net:'RETURN',x:100,y:30,hw:10,hh:10,shape:'OVAL',ang:0,layer:1}],nets:[{name:'DATA',pins:['A:1','B:1']},{name:'RETURN',pins:[]}],netWidths:{DATA:8},copperLayers:2,groundNet:'RETURN',outlineSegs:[],bounds:{minX:0,minY:0,maxX:240,maxY:160}});
function session(m){return `(session test (placement (resolution mil 1000) ${m.pads.map((p,i)=>`(component I${i} (place ${p.id} ${p.x*1000} ${p.y*1000} front 0))`).join(' ')}) (routes (resolution mil 1000) (library_out (padstack THROUGH ${m.layers.map(l=>`(shape (circle L${l} ${m.via.diameter*1000} 0 0))`).join(' ')})) (network_out (net DATA (wire (path L1 8000 40000 80000 100000 80000)) (wire (path L2 8000 100000 80000 180000 80000)) (via THROUGH 100000 80000)))))`;}
test('Specctra不按位号推断；排除铺铜网的物理焊盘保留为独立障碍，SES按分辨率恢复mil',()=>{
  const a=fixture(),r=exportSpecctra(a),root=parseSExpression(r.dsn.replace('(string_quote ")',''));
  assert.equal(root[0],'pcb');assert.match(r.dsn,/\(pins P0-1 P1-1\)/);assert.match(r.dsn,/\(net "__OBSTACLE_2" \(pins P2-1\)\)/);
  const route=importSpecctraSession(session(r.manifest),r.manifest);
  assert.equal(route.lines.length,2);assert.equal(route.lines[0].w,8);assert.equal(route.vias.length,1);assert.equal(route.vias[0].x,100);
  assert.equal(route.report.acceptance,'NOT_VERIFIED');assert.equal(route.report.failed,undefined);
});
test('SES拒绝移动器件、未知铜层、排除网络铜箔、篡改孔径及不完整数据',()=>{
  const m=exportSpecctra(fixture()).manifest,s=session(m);
  for(const t of [s.replace('P0 40000','P0 41000'),s.replace('(path L1','(path L15'),s.replace('(net DATA','(net __OBSTACLE_2'),s.replace('circle L1 24020','circle L1 20000'),s.slice(0,-1)])assert.throws(()=>importSpecctraSession(t,m));
  assert.throws(()=>exportSpecctra({...fixture(),slots:[{x:100,y:80,radius:10}]}),/开槽/);
});
test('the pinned export grid permits half-step placement rounding, not a move or a duplicate',()=>{
  const a=fixture();a.pads[0].x=40.005;a.pads[0].y=80.005;
  const m=exportSpecctra(a).manifest,s=session(m).replace(/P0 [^ ]+ [^ ]+ front/,'P0 40010 80010 front');
  assert.throws(()=>importSpecctraSession(s,m),/SES/);
  assert.equal(importSpecctraSession(s,m,{placementGridMil:.01}).lines.length,2);
  for(const bad of [s.replace('40010 80010','40020 80010'),s.replace('40010 80010','40009 80009').replace('80009','80001'),
    s.replace('(place P0 40010 80010 front 0)','(place P0 40010 80010 front 0) (place P0 40010 80010 front 0)'),
    s.replace('(component I0','(component I1')])assert.throws(()=>importSpecctraSession(bad,m,{placementGridMil:.01}));
});
test('a declared minimum is preserved for both general and line-to-line clearance',()=>{
  const a={...fixture(),minimumClearanceMil:6.25};
  assert.match(exportSpecctra(a).dsn,/\(clearance 6\.3\) \(clearance 6\.3 \(type wire_wire\)\)/);
  assert.throws(()=>exportSpecctra({...a,minimumClearanceMil:-1}),/clearance/);
});
test('后端自动收颈不能绕过实际目标宽度；只保护限定短出口时主干仍可重排',()=>{
  const a=fixture(),m=exportSpecctra(a).manifest;
  const narrowed=importSpecctraSession(session(m).replace('L1 8000','L1 6000'),m),assessment=assessRoute(a,narrowed);
  assert.equal(assessment.ok,false);assert.ok(assessment.violations.some(v=>v.rule==='TARGET_WIDTH'&&v.actual===6&&v.target===8));
  a.netWidths.DATA=20;
  const initialCopper={lines:[{net:'DATA',layer:1,w:8,x1:40,y1:80,x2:80,y2:80},{net:'DATA',layer:1,w:20,x1:80,y1:80,x2:150,y2:80}],vias:[]};
  const r=exportSpecctra(a,{initialCopper,protectOnlyNecks:true});
  assert.equal((r.dsn.match(/\(type protect\)/g)||[]).length,1);assert.equal(r.manifest.initialCopperMode,'MOVABLE_TRUNKS_FIXED_NECKS');
});

test('地通道与地孔使用路由专用障碍盘，真实器件不移动且不导出普通地线',()=>{
 const a=fixture(),l={net:'RETURN',layer:1,w:8,x1:80,y1:30,x2:120,y2:30},v={net:'RETURN',x:120,y:30,diameter:24.02,holeDiameter:12.01,stitching:true},ex=exportSpecctra(a,{reservedLines:[l],fixedGroundVias:[v]}),m=ex.manifest;
 assert.equal(m.pads.length,a.pads.length+2);assert.equal(m.groundReservations.obstaclePads,2);assert.equal(m.pads.filter(p=>p.virtual).length,2);
 assert.doesNotMatch(ex.dsn,/\(wire[^\n]*\(net "RETURN"\)/);assert.doesNotMatch(ex.dsn,/\(keepout/);
 const r=importSpecctraSession(session(m),m);assert.equal(r.lines.some(l=>l.net==='RETURN'),false);assert.deepEqual(r.vias.find(v=>v.net==='RETURN'),v);
 for(const bad of [{...l,net:'DATA'},{...l,w:-1},{...l,layer:15}])assert.throws(()=>exportSpecctra(a,{reservedLines:[bad]}));
 assert.throws(()=>exportSpecctra(a,{fixedGroundVias:[{...v,holeDiameter:30}]}));
});

test('后端声称0未布通但输出空SES仍拒绝，虚拟障碍漏项也拒绝',()=>{
 const m=exportSpecctra(fixture(),{reservedLines:[{net:'RETURN',layer:1,w:8,x1:80,y1:30,x2:120,y2:30}]}).manifest;
 const empty='(session test (placement (resolution mil 1000)) (routes (resolution mil 1000) (network_out)))';assert.throws(()=>importSpecctraSession(empty,m),/放置/);
 const original=session(m),virtual=m.pads.find(p=>p.virtual);assert.throws(()=>importSpecctraSession(original.replace(`(component I${m.pads.indexOf(virtual)} (place ${virtual.id} ${virtual.x*1000} ${virtual.y*1000} front 0))`,''),m),/放置/);
});
test('用户网名与内部障碍前缀相同时仍保持独立，不能合并为虚拟导体',()=>{
 const a=fixture();a.nets[0].name='__OBSTACLE_2';a.netWidths={'__OBSTACLE_2':8};for(const p of a.pads.filter(p=>p.net==='DATA'))p.net='__OBSTACLE_2';
 const m=exportSpecctra(a).manifest;assert.equal(m.pads[0].internalNet,'__OBSTACLE_2');assert.notEqual(m.pads[2].internalNet,'__OBSTACLE_2');
});

test('导入可移动铜箔结果不恢复旧主干，强制线和输入哈希仍保留',()=>{
 const a=fixture(),first={net:'DATA',layer:1,w:8,x1:40,y1:80,x2:60,y2:80},old={net:'DATA',layer:1,w:8,x1:60,y1:80,x2:150,y2:80};
 const initialCopper={lines:[first,old],vias:[]},ex=exportSpecctra(a,{initialCopper,protectOnlyNecks:true,mandatoryLines:[first],movableNets:['DATA']});
 assert.deepEqual(ex.manifest.fixedCopper.lines,[first]);
 const imported=importSpecctraSession(session(ex.manifest),ex.manifest,{initialCopper});
 assert.ok(imported.lines.some(l=>l.x1===40&&l.x2===60));assert.equal(imported.lines.some(l=>l.x1===60&&l.x2===150),false);
 assert.throws(()=>importSpecctraSession(session(ex.manifest),ex.manifest,{initialCopper:{lines:[{...first,x1:41},old],vias:[]}}),/binding/);
 assert.throws(()=>exportSpecctra(a,{initialCopper,mandatoryLines:[{...first,x1:41}]}),/absent/);
 assert.throws(()=>exportSpecctra(a,{initialCopper,movableNets:['UNKNOWN']}),/scope/);
});

test('输入铜箔精确反向重复只保留一条，不能制造自重叠的假净空错误',()=>{
 const a=fixture(),l={net:'DATA',layer:1,w:8,x1:40,y1:80,x2:100,y2:80},r={...l,x1:l.x2,y1:l.y2,x2:l.x1,y2:l.y1};
 const ex=exportSpecctra(a,{initialCopper:{lines:[l,r],vias:[]}});
 assert.equal(ex.manifest.fixedCopper.lines.length,1);
 assert.equal((ex.dsn.match(/\(wire /g)||[]).length,1);
});

test('地通道和落地地孔属于同一预留网络，不能互相报净空冲突',()=>{
 const a=fixture(),l={net:'RETURN',layer:1,w:8,x1:80,y1:30,x2:120,y2:30},v={net:'RETURN',x:120,y:30,diameter:24.02,holeDiameter:12.01,stitching:true};
 const m=exportSpecctra(a,{reservedLines:[l],fixedGroundVias:[v]}).manifest;
 const corridor=m.pads.find(p=>p.k==='__GROUND_CORRIDOR:0'),via=m.pads.find(p=>p.k==='__GROUND_VIA:0');
 assert.equal(corridor.internalNet,via.internalNet);
 assert.equal(m.activeNets.includes(corridor.internalNet),false);
});

test('单点退化走线被跳过并计数，不能因此掩盖未连通',()=>{
 const a=fixture(),m=exportSpecctra(a).manifest;
 // 一条只有起点、没有终点的残桩：真正让整板 414 条走线作废的就是这种 5 记号 path。
 const stub=session(m).replace('(path L1 8000 40000 80000 100000 80000)','(path L1 8000 40000 80000)');
 const r=importSpecctraSession(stub,m);
 assert.equal(r.report.degeneratePaths,1);
 assert.equal(r.report.degenerateSamples.length,1);
 assert.equal(r.report.degenerateSamples[0].net,'DATA');
 assert.equal(r.report.degenerateSamples[0].layer,1);
 assert.equal(r.report.degenerateSamples[0].x,40);
 // 退化段不产生铜箔：只剩 L2 那条正常走线
 assert.equal(r.lines.length,1);
 assert.equal(r.lines[0].layer,2);
 assert.equal(r.lines.some(l=>l.layer===1),false);
 // 跳过不等于放行：A:1 确实仍未连通，独立评估必须报出来
 const assessment=assessRoute(a,r);
 assert.equal(assessment.ok,false);
 assert.ok(assessment.violations.some(v=>v.rule==='UNCONNECTED'&&v.net==='DATA'));
});

test('退化段之外的结构损坏仍然整体拒绝',()=>{
 const m=exportSpecctra(fixture()).manifest,base=session(m);
 // 坐标个数为奇数（4 个数字 = width+3 坐标）
 assert.throws(()=>importSpecctraSession(base.replace('(path L1 8000 40000 80000 100000 80000)','(path L1 8000 40000 80000 100000)'),m),/走线结构无效/);
 // 连一个坐标对都没有
 assert.throws(()=>importSpecctraSession(base.replace('(path L1 8000 40000 80000 100000 80000)','(path L1 8000)'),m),/走线结构无效/);
 // 退化段也不能绕过铜层校验
 assert.throws(()=>importSpecctraSession(base.replace('(path L1 8000 40000 80000 100000 80000)','(path L15 8000 40000 80000)'),m),/未知铜层/);
 // 退化段同样不能为排除网络生成铜箔
 assert.throws(()=>importSpecctraSession(base.replace('(net DATA (wire (path L1','(net __OBSTACLE_2 (wire (path L1'),m),/排除网络/);
});
