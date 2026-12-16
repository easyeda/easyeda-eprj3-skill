import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRules,checkSegment,checkVia} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {inspectRoutingQuality,inspectNativeRoutingQuality} from '../../02-pcb-generator/assets/runtime/interactive/routing-quality.mjs';
import {copperBoundaryCheck,rectangularCopperOutline,routingCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {pcbRouteQuality} from '../../02-pcb-generator/assets/runtime/scripts/pcb-route-quality.mjs';
import {validateCustomPath,pathCandidates} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {assessRoute} from '../../02-pcb-generator/assets/runtime/scripts/pcb-route-repair.mjs';
import {routeAssessmentScore,compareRouteScores} from '../../02-pcb-generator/assets/runtime/scripts/pcb-route-score.mjs';
const rules=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12});
const line=(x1,y1,x2,y2,extra={})=>({net:'S',layerId:1,widthMil:8,x1,y1,x2,y2,...extra});
const board=(lines=[])=>({copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  components:[{componentId:'J',ref:'J',pads:[{padNumber:'1',net:'S',x:100,y:100,hw:5,hh:5,layerId:1},
    {padNumber:'2',net:'S',x:700,y:500,hw:5,hh:5,layerId:1}]}],lines,vias:[]});
const failed=r=>r.checks.filter(c=>c.status==='FAIL').map(c=>c.rule);
const style=r=>r.checks.find(c=>c.rule==='TRACE_ACUTE_CORNER');
test('project forbids exposed right angles consistently in custom, candidate and final geometry',()=>{
  const strict=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
    routingStyle:{forbidExposedRightAngles:true}});
  const first=line(100,100,400,100),second=line(400,100,400,500),b=board([first]);
  assert.ok(failed(checkSegment(b,second,strict,{anchor:'start'})).includes('TRACE_RIGHT_ANGLE'));
  assert.ok(validateCustomPath(board(),{net:'S',segments:[first,second]},strict).failed.some(c=>c.rule==='TRACE_RIGHT_ANGLE'));
  assert.equal(inspectRoutingQuality(board([first,second]),strict).ok,false);
  const raw={pads:[],vias:[],lines:[first,second].map(l=>({...l,layer:l.layerId,w:l.widthMil})),
    docs:[{docType:'PCB',recs:[{type:'POLY',body:{layerId:11,path:[0,0,'L',1000,0,1000,1000,0,1000,0,0]}}]}]};
  assert.equal(inspectNativeRoutingQuality(raw,strict).checks.find(c=>c.rule==='TRACE_RIGHT_ANGLE').status,'FAIL');
  b.vias=[{id:'anchor',net:'S',x:400,y:100,diameterMil:24,holeMil:12}];
  assert.equal(checkSegment(b,second,strict,{anchor:'start'}).ok,true);
  const candidates=pathCandidates(board(),{net:'S',from:{ref:'J',padNumber:'1'},to:{ref:'J',padNumber:'2'}},strict);
  assert.ok(candidates.candidates.length);
  for(const c of candidates.candidates)assert.equal(inspectRoutingQuality(board(c.segments),strict).ok,true);
  assert.throws(()=>buildRules({routingStyle:{forbidExposedRightAngles:'yes'}}),/routingStyle/);
});

for(const [name,l,expected]of [['horizontal',line(100,100,400,100),true],['vertical',line(100,100,100,400),true],
  ['diagonal',line(100,100,400,400),true],['arbitrary',line(100,100,400,350),false]])
  test('方向准入 '+name,()=>assert.equal(checkSegment(board(),l,rules,{anchor:'start'}).ok,expected));

test('前段末端反向45度回折被拒；90度和135度合法',()=>{
  const b=board([line(100,100,400,100,{id:'old'})]);
  assert.equal(style(checkSegment(b,line(400,100,300,200),rules,{anchor:'start'})).status,'FAIL');
  assert.equal(checkSegment(b,line(400,100,400,300),rules,{anchor:'start'}).ok,true);
  assert.equal(checkSegment(b,line(400,100,500,200),rules,{anchor:'start'}).ok,true);
});

test('长线中点的斜接和两条尚未原生拆分的同网交叉同样检出锐角',()=>{
  const b=board([line(200,300,600,300,{id:'old'})]);
  assert.equal(style(checkSegment(b,line(400,300,500,400),rules,{anchor:'start'})).status,'FAIL');
  assert.equal(style(checkSegment(b,line(300,200,500,400),rules,{anchor:'none'})).status,'FAIL');
  assert.equal(style(checkSegment(b,line(400,200,400,400),rules,{anchor:'none'})).status,'PASS');
});

test('另一层的投影相交不产生锐角；盘内或孔内铜已覆盖的节点不误判裸露角',()=>{
  const b=board([line(200,300,600,300,{id:'old',layerId:2})]);
  assert.equal(style(checkSegment(b,line(400,300,500,400),rules,{anchor:'none'})).status,'PASS');
  b.lines[0].layerId=1;b.vias=[{net:'S',x:400,y:300,diameterMil:24,holeMil:12}];
  assert.equal(style(checkSegment(b,line(400,300,500,400),rules,{anchor:'start'})).status,'PASS');
  b.vias=[];b.components[0].pads.push({padNumber:'3',net:'S',x:400,y:300,hw:10,hh:10,layerId:1});
  assert.equal(style(checkSegment(b,line(400,300,500,400),rules,{anchor:'start'})).status,'PASS');
});

test('同网其他位置的历史缺陷仍在终检报告中；不能当作每个新动作的失败',()=>{
  const b=board([line(500,200,700,200),line(700,200,650,250)]);
  assert.equal(checkSegment(b,line(100,100,200,100),rules,{anchor:'start'}).ok,true);
  assert.equal(inspectRoutingQuality(b,rules).ok,false);
});

test('整个中心线在板外且离每条边很远仍拒绝，不能只比较到边缘的无符号距离',()=>{
  const b=board(),l=line(1100,1200,1500,1200);
  const c=copperBoundaryCheck(b.outline,l,12);assert.equal(c.status,'FAIL');assert.ok(c.insetMil<0);
  assert.ok(failed(checkSegment(b,l,rules,{anchor:'none'})).includes('COPPER_EDGE'));
});

test('线宽与孔径的完整外廓都参与板边检查；精确边距允许，真实不足拒绝',()=>{
  const b=board();
  assert.equal(copperBoundaryCheck(b.outline,line(100,16,500,16),12).status,'PASS');
  assert.equal(copperBoundaryCheck(b.outline,line(100,15.9999,500,15.9999),12).status,'FAIL');
  assert.equal(checkVia(b,{net:'S',x:24,y:500,diameterMil:24,holeMil:12},rules).ok,true);
  assert.equal(checkVia(b,{net:'S',x:23.9999,y:500,diameterMil:24,holeMil:12},rules).ok,false);
  assert.equal(copperBoundaryCheck(b.outline,line(100,4,500,4),0).status,'PASS');
});

for(const outline of [null,{error:'UNREADABLE_OUTLINE',bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  {bbox:{x0:0,y0:0,x1:1000,y1:1000},reader:'native-file'},
  {count:2,bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  {closed:false,bbox:{x0:0,y0:0,x1:1000,y1:1000}}])
  test('缺失/损坏/多板框不能以PENDING放行 '+JSON.stringify(outline),()=>{
    const b={...board(),outline};assert.ok(failed(checkSegment(b,line(100,100,200,100),rules,{anchor:'start'})).includes('COPPER_EDGE'));
    assert.equal(checkVia(b,{net:'S',x:500,y:500,diameterMil:24,holeMil:12},rules).ok,false);
    assert.equal(inspectRoutingQuality(b,rules).ok,false);
  });

test('严格矩形兼容入口继续拒绝凹形、弧边、自交和未闭合路径',()=>{
  for(const path of [[0,0,'L',1000,0,1000,400,400,400,400,1000,0,1000,0,0],
    [0,0,'L',1000,0,'ARC',1000,1000,0,1000,0,0],[0,0,'L',1000,1000,1000,0,0,1000,0,0],
    [0,0,'L',1000,0,1000,1000,0,1000]])
    assert.equal(rectangularCopperOutline({path,bbox:board().outline.bbox}).ok,false);
  const args={bounds:{minX:0,minY:0,maxX:1000,maxY:1000},outlineSegs:[{x1:0,y1:0,x2:1000,y2:0},{x1:0,y1:0,x2:0,y2:1000}]};
  assert.equal(rectangularCopperOutline(routingCopperOutline(args)).ok,false);
});

test('actual concave outlines use the same full-copper checks for actions and final inspection',()=>{
  const outline={path:[0,0,'L',1000,0,1000,1000,600,1000,600,400,400,400,400,1000,0,1000,0,0],
    bbox:{x0:0,y0:0,x1:1000,y1:1000},count:1,closed:true};
  const b={...board(),outline},crossing=line(200,700,800,700),legal=line(200,300,800,300);
  assert.ok(failed(checkSegment(b,crossing,rules,{anchor:'none'})).includes('COPPER_EDGE'));
  assert.equal(checkSegment(b,legal,rules,{anchor:'none'}).ok,true);
  assert.equal(inspectRoutingQuality({...b,lines:[crossing]},rules).ok,false);
  assert.equal(inspectRoutingQuality({...b,lines:[legal]},rules).ok,true);
  assert.equal(checkVia(b,{net:'S',x:500,y:700,diameterMil:24,holeMil:12},rules).ok,false);
  assert.equal(checkVia(b,{net:'S',x:500,y:300,diameterMil:24,holeMil:12},rules).ok,true);
  const raw={pads:[],lines:[{...crossing,layer:1,w:8}],vias:[],docs:[{docType:'PCB',recs:[{type:'POLY',id:'outline',body:{layerId:11,path:outline.path}}]}]};
  assert.equal(inspectNativeRoutingQuality(raw,{edgeClearanceMil:12}).ok,false);
  raw.lines=[{...legal,layer:1,w:8}];assert.equal(inspectNativeRoutingQuality(raw,{edgeClearanceMil:12}).ok,true);
});

test('非有限坐标、零长导线和损坏孔尺寸明确失败，不抛几何异常冒充通过',()=>{
  for(const l of [line(100,100,100,100),line(NaN,100,200,100),line(100,100,200,100,{widthMil:Infinity})]){
    assert.equal(checkSegment(board(),l,rules,{anchor:'none'}).ok,false);
    assert.equal(inspectRoutingQuality(board([l]),rules).ok,false);
  }
});

test('同一锐角在单段准入、自定义路径、整板终检采用一致硬结论',()=>{
  const first=line(100,100,400,100),second=line(400,100,300,200),b=board([first]);
  assert.equal(style(checkSegment(b,second,rules,{anchor:'start'})).status,'FAIL');
  assert.ok(validateCustomPath(board(),{net:'S',segments:[first,second]},rules).failed.some(c=>c.rule==='TRACE_ACUTE_CORNER'));
  assert.equal(inspectRoutingQuality(board([first,second]),rules).checks.find(c=>c.rule==='TRACE_ACUTE_CORNER').status,'FAIL');
  const candidates=pathCandidates(board(),{net:'S',from:{ref:'J',padNumber:'1'},to:{ref:'J',padNumber:'2'}},rules);
  assert.ok(candidates.candidates.length>0);
  for(const c of candidates.candidates)assert.equal(validateCustomPath(board(),{net:'S',segments:c.segments},rules).ok,true);
});

test('离线整板候选评估不再忽略全在板外的铜箔或锐角',()=>{
  const args={pads:[],nets:[{name:'S',pins:['A','B']}],outlineSegs:[],bounds:{minX:0,minY:0,maxX:1000,maxY:1000},copperLayers:2,groundLayer:15};
  const r=assessRoute(args,{lines:[{net:'S',layer:1,w:8,x1:1100,y1:1200,x2:1500,y2:1200}],vias:[]});
  assert.ok(r.violations.some(c=>c.rule==='COPPER_EDGE'));
  const raw={pads:[],vias:[],lines:[{net:'S',layer:1,w:8,x1:200,y1:300,x2:600,y2:300},{net:'S',layer:1,w:8,x1:300,y1:200,x2:500,y2:400}]};
  assert.ok(pcbRouteQuality(raw).acuteCorners.length>0);
});

test('冻结的h工程真实缺陷：原生文件的任意方向与裸露锐角必须被终检列出',()=>{
  const fixture=JSON.parse(fs.readFileSync('05-tests/fixtures/routing/h-quality-regression.json','utf8'));
  const r=inspectNativeRoutingQuality(fixture,{edgeClearanceMil:12});
  assert.equal(r.status,'FAIL');
  assert.ok(r.checks.find(c=>c.rule==='TRACE_DIRECTION').violations.length>=1);
  assert.ok(r.checks.find(c=>c.rule==='TRACE_ACUTE_CORNER').violations.length>=1);
});

test('越框或锐角即使多连了网络，也不能在候选排序中优于规范的部分结果',()=>{
  const args={},safe={violations:[{rule:'UNCONNECTED',net:'S',nets:['S'],groups:2}]};
  for(const rule of ['COPPER_EDGE','TRACE_DIRECTION','TRACE_ACUTE_CORNER']){
    const unsafe={violations:[{rule,net:'S',nets:['S']}]};
    assert.ok(compareRouteScores(routeAssessmentScore(args,safe),routeAssessmentScore(args,unsafe))<0);
  }
});
