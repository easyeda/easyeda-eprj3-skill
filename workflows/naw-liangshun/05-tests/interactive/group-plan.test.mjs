import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules,fanoutProgress,withLayoutKeyCache} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {groupPreview,layerChangeCandidates,checkSteps,nextPlanStep,stepPresent,writeGroupPlan,readGroupPlan} from '../../02-pcb-generator/assets/runtime/interactive/group-plan.mjs';
import {planStepAction} from '../../02-pcb-generator/assets/runtime/interactive/suggest-actions.mjs';
import {validateSuggestRequest,validateActionRequest,sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {taskDirs} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {routeStyleScore} from '../../02-pcb-generator/assets/runtime/interactive/route-style.mjs';

const rules=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12});
const comp=(ref,x,y,net,px,py)=>({componentId:'c-'+ref,ref,x,y,layerId:1,pads:[{padNumber:'1',net,x:px,y:py,hw:10,hh:10,layerId:1}]});
/* A 横向、B 纵向，两条连接在顶层必然交叉：各自单独合法，同时布则必须有一条换层 */
const board=()=>({copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},lines:[],vias:[],
  components:[comp('A1',100,500,'A',200,500),comp('A2',900,500,'A',800,500),comp('B1',500,100,'B',500,200),comp('B2',500,900,'B',500,800)]});
const conn=(net,a,b,extra={})=>({net,from:{ref:a,padNumber:'1'},to:{ref:b,padNumber:'1'},...extra});
const conns=[conn('A','A1','A2',{layerChange:{layerId:2}}),conn('B','B1','B2',{layerChange:{layerId:2}})];
const put=(b,s,i)=>s.action==='create_via'?{...b,vias:[...b.vias,{...s.parameters,id:'v'+i}]}:{...b,lines:[...b.lines,{...s.parameters,id:'l'+i}]};

function layoutCacheFixture() {
  const b=board();let keyReads=0;
  Object.defineProperty(b.outline,'cacheProbe',{enumerable:true,get(){keyReads++;return true;}});
  const layoutKey=sha256(stableStringify({outline:b.outline,copperLayers:b.copperLayers,
    components:b.components.map(c=>({ref:c.ref,x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId,pads:c.pads}))}));
  const R={...rules,signalFanout:{mode:'outward'},fanoutBinding:{ok:true,layoutKey,
    optionsKey:stableStringify({signalFanout:{mode:'outward'},groundAccess:rules.groundAccess,groundPour:rules.groundPour}),
    plan:{enabled:true,stems:[]}}};
  keyReads=0;
  return {b,R,reads:()=>keyReads};
}

test('group preview shares one layout-key calculation across checked virtual copper and releases it after return',()=>{
  const {b,R,reads}=layoutCacheFixture(),req={kind:'group',connections:conns};
  const result=groupPreview(b,req,R);
  assert.equal(result.complete,true);assert.equal(result.selections.length,2);assert.equal(result.totalVias,2);
  assert.equal(reads(),1);
  b.components[0].x+=1;
  assert.equal(fanoutProgress(b,R,'A').ok,false);
  assert.equal(reads(),2);
  const stale=groupPreview(b,req,R);
  assert.equal(stale.reason,'OUTWARD_FANOUT_PREREQUISITE');
  assert.equal(reads(),3);
});

test('nested group planning recomputes changed layout identities and clears its cache when preview throws',()=>{
  const {b,R,reads}=layoutCacheFixture(),req={kind:'group',connections:[conn('A','A1','A2')]};
  withLayoutKeyCache(()=>{
    assert.equal(groupPreview(b,req,R).complete,true);
    const virtual={...b,lines:[{id:'other-layer',net:'B',layerId:2,x1:500,y1:200,x2:500,y2:800,widthMil:8}]};
    assert.equal(groupPreview(virtual,req,R).complete,true);
    assert.equal(reads(),1);
    for(const changed of [{...b,components:b.components.map((c,i)=>i?c:{...c,x:c.x+1})},
      {...b,outline:{...b.outline,bbox:{...b.outline.bbox,x1:1100}}}, {...b,copperLayers:4}]) {
      assert.equal(groupPreview(changed,req,R).reason,'OUTWARD_FANOUT_PREREQUISITE');
    }
  });
  const failure=new Error('endpoint read failed'),broken={get x(){throw failure;}};
  assert.throws(()=>groupPreview(b,{kind:'group',connections:[...req.connections,{net:'B',from:broken,to:{x:1,y:1}}]},R),
    error=>error===failure);
  b.components[0].x+=1;
  assert.equal(fanoutProgress(b,R,'A').ok,false);
});

test('逐条取最短会互相阻挡；同模块预演找到能共存的组合，并用同一准入整序复查',()=>{
  const r=groupPreview(board(),{kind:'group',connections:conns},rules);
  assert.equal(r.greedy.complete,false);assert.equal(r.greedy.reason,'BLOCKED_BY_EARLIER_CHOICE');assert.deepEqual(r.greedy.blockedBy,['A']);
  assert.equal(r.complete,true);assert.equal(r.selections.length,2);assert.equal(r.totalVias,2);
  assert.ok(r.selections.some(s=>s.kind==='layer-change'&&s.layerId===2));
  assert.equal(checkSteps(board(),r.selections.flatMap(s=>s.steps),rules).ok,true);
  assert.equal(r.nextStep,'EXECUTE_PLAN_STEP_BY_STEP');
});

test('不允许换层时如实报告无法共存及阻挡网络，不生成计划',()=>{
  const r=groupPreview(board(),{kind:'group',connections:[conn('A','A1','A2'),conn('B','B1','B2')]},rules);
  assert.equal(r.complete,false);assert.equal(r.unresolved[0].net,'B');assert.deepEqual(r.unresolved[0].blockedByGroupNets,['A']);
  assert.equal(r.nextStep,'ADD_LAYER_CHANGE_OR_ADJUST_GROUP');
});

test('换层候选只用实测铜层；每个候选逐步合法且两端回到焊盘层',()=>{
  assert.equal(layerChangeCandidates(board(),conn('B','B1','B2',{layerChange:{layerId:15}}),rules).reason,'LAYER_UNAVAILABLE');
  const r=layerChangeCandidates(board(),conn('B','B1','B2',{layerChange:{layerId:2}}),rules);
  assert.ok(r.ok&&r.candidates.length>0);
  for(const c of r.candidates){
    assert.equal(checkSteps(board(),c.steps,rules).ok,true);
    assert.equal(c.steps.filter(s=>s.action==='create_via').length,2);
    const segs=c.steps.filter(s=>s.action==='create_segment');assert.equal(segs.at(-1).parameters.layerId,1);assert.equal(segs.at(-1).parameters.anchorMode,'both');
  }
});

function centeredLongPadFixture({offset=0,walls=[]}={}){
  const b={copperLayers:4,outline:{bbox:{x0:0,y0:0,x1:1500,y1:1200}},lines:walls.map((y,i)=>({id:'wall-'+i,net:'BLOCK_'+i,
    layerId:1,x1:450,y1:y,x2:550,y2:y,widthMil:8})),vias:[],components:[]};
  const angle=Math.PI/2,c=Math.cos(angle),s=Math.sin(angle),local=[[-50,-5],[50,-5],[50,5],[-50,5]];
  const polygonPoints=local.map(([x,y])=>[500+x*c-y*s,500+x*s+y*c]);
  b.components=[
    {componentId:'long-start',ref:'LONG_START',x:500,y:500+offset,rotationDeg:0,layerId:1,
      pads:[{padNumber:'1',net:'SIG',x:500,y:500,hw:5,hh:50,w:10,h:100,rotationDeg:90,layerId:1,polygonPoints}]},
    {componentId:'through-end',ref:'THRU_END',x:1000,y:500,rotationDeg:0,layerId:1,
      pads:[{padNumber:'1',net:'SIG',x:1000,y:500,hw:10,hh:10,w:20,h:20,layerId:12,through:true}]},
  ];
  return b;
}

const centeredLongConn=()=>conn('SIG','LONG_START','THRU_END',{layerChange:{layerId:2}});

test('旋转细长焊盘居中时按真实长轴两侧生成合法引出',()=>{
  const b=centeredLongPadFixture(),r=layerChangeCandidates(b,centeredLongConn(),buildRules({layers:4,signalWidthMil:8,clearanceMil:6,
    edgeClearanceMil:12}),{count:60,budget:{maxShapes:3000,maxDurationMs:5000}});
  assert.equal(r.ok,true);
  const signs=new Set(r.candidates.filter(x=>x.steps[0]?.action==='create_segment')
    .map(x=>Math.sign(x.steps[0].parameters.y2-x.steps[0].parameters.y1)));
  assert.deepEqual(signs,new Set([-1,1]));
  for(const candidate of r.candidates)assert.equal(checkSteps(b,candidate.steps,buildRules({layers:4,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12})).ok,true);
});

test('长轴一侧被铜线挡住时仍选择另一侧；两侧均阻挡时不放宽准入',()=>{
  const R=buildRules({layers:4,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12});
  const oneSide=layerChangeCandidates(centeredLongPadFixture({walls:[570]}),centeredLongConn(),R,
    {count:60,budget:{maxShapes:3000,maxDurationMs:5000}});
  assert.equal(oneSide.ok,true);
  assert.ok(oneSide.candidates.every(x=>Math.sign(x.steps[0].parameters.y2-x.steps[0].parameters.y1)===-1));
  const both=layerChangeCandidates(centeredLongPadFixture({walls:[430,570]}),centeredLongConn(),R,
    {count:60,budget:{maxShapes:3000,maxDurationMs:5000}});
  assert.equal(both.ok,false);
  assert.ok((both.failures.COPPER_CLEARANCE||0)>0);
});

test('偏心细长焊盘仍只沿已判定的外侧引出',()=>{
  const b=centeredLongPadFixture({offset:80}),R=buildRules({layers:4,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12});
  const r=layerChangeCandidates(b,centeredLongConn(),R,{count:60,budget:{maxShapes:3000,maxDurationMs:5000}});
  assert.equal(r.ok,true);
  assert.ok(r.candidates.every(x=>Math.sign(x.steps[0].parameters.y2-x.steps[0].parameters.y1)===-1));
});

function chamferFixture() {
  const b={...board(),components:[comp('START',100,200,'S',200,200),comp('END',900,600,'S',800,600),
    comp('BLOCK1',400,400,'OTHER',400,400),comp('BLOCK2',600,400,'OTHER',600,400)]};
  for(const c of b.components.slice(0,2))Object.assign(c.pads[0],{layerId:12,through:true});
  for(const c of b.components.slice(2))c.pads[0].layerId=2;
  return {b,c:conn('S','START','END',{layerChange:{layerId:2}})};
}

test('layer-change middle chamfers rank by the same checked-step style score before count truncation',()=>{
  const {b,c}=chamferFixture(),before=structuredClone(b),viaPenaltyMil=1000;
  const r=layerChangeCandidates(b,c,rules,{count:8,viaPenaltyMil,budget:{maxShapes:50,maxDurationMs:5000}});
  assert.equal(r.ok,true);assert.deepEqual(b,before);
  assert.equal(r.scoring.objective,'SOFT');assert.equal(r.scoring.viaPenaltyMil,viaPenaltyMil);
  assert.ok(r.candidates[0].id.endsWith('xy-chamfer-all-24'));
  assert.equal(r.candidates[0].style.rightAngleBends,0);
  assert.ok(r.candidates.some(x=>x.style.rightAngleBends===1));
  for(const [i,x] of r.candidates.entries()){
    assert.deepEqual(x.style,routeStyleScore(x.steps,{board:b,viaPenaltyMil}));
    assert.equal(x.score,x.style.scoreMil);assert.equal(x.vias,0);
    assert.equal(checkSteps(b,x.steps,rules).ok,true);
    if(i)assert.ok(x.score>=r.candidates[i-1].score);
  }
  const first=layerChangeCandidates(b,c,rules,{count:1,viaPenaltyMil,budget:{maxShapes:50,maxDurationMs:5000}});
  assert.equal(first.candidates[0].id,r.candidates[0].id);
});

test('a low-score chamfer still fails the shared clearance check and shape budgets remain bounded',()=>{
  const {b,c}=chamferFixture(),blocker=comp('BEVEL_BLOCK',788,212,'OTHER',788,212);
  Object.assign(blocker.pads[0],{layerId:2,hw:.5,hh:.5});b.components.push(blocker);
  const options={count:8,viaPenaltyMil:1000,budget:{maxShapes:50,maxDurationMs:5000}};
  const r=layerChangeCandidates(b,c,rules,options);
  assert.equal(r.ok,true);assert.ok(r.failures.PAD_CLEARANCE>0);
  assert.ok(!r.candidates.some(x=>x.id.endsWith('xy-chamfer-all-24')||x.id.endsWith('xy-chamfer-all-16')));
  assert.ok(r.candidates.some(x=>x.id.endsWith('xy-chamfer-all-8')));
  for(const x of r.candidates)assert.equal(checkSteps(b,x.steps,rules).ok,true);
  const limited=layerChangeCandidates(b,c,rules,{...options,budget:{maxShapes:1,maxDurationMs:5000}});
  assert.equal(limited.ok,false);assert.equal(limited.search.considered,1);assert.equal(limited.search.exhausted,true);
  assert.ok(limited.failures.PAD_CLEARANCE>0);
});

test('group layer scoring inspects existing copper and protects an actual branch at an internal right angle',()=>{
  const {b,c}=chamferFixture();
  b.lines=[{id:'existing-branch',net:'S',layerId:2,x1:200,y1:600,x2:100,y2:700,widthMil:8}];
  const before=structuredClone(b),viaPenaltyMil=1000;
  const r=layerChangeCandidates(b,c,rules,{count:12,viaPenaltyMil,budget:{maxShapes:100,maxDurationMs:5000}});
  assert.equal(r.ok,true);assert.deepEqual(b,before);
  const raw=r.candidates.find(x=>x.id==='via-L2-thru-thru-yx');
  assert.ok(raw,JSON.stringify(r.candidates.map(x=>x.id)));assert.equal(raw.style.pathMetrics.rightAngleBends,1);
  assert.equal(raw.style.rightAngleBends,0);assert.equal(raw.style.protectedRightAngleJunctions.length,1);
  assert.deepEqual(raw.style,routeStyleScore(raw.steps,{board:b,viaPenaltyMil}));
  assert.ok(routeStyleScore(raw.steps,{viaPenaltyMil}).scoreMil>raw.score);
  assert.equal(checkSteps(b,raw.steps,rules).ok,true);
});

test('group selections and DFS totals expose shared bend and via soft scores',()=>{
  const b=board();b.components[1].y=700;b.components[1].pads[0].y=700;
  const single=groupPreview(b,{kind:'group',connections:[conn('A','A1','A2')]},rules);
  assert.equal(single.complete,true);assert.ok(single.selections[0].style.bends>0);
  assert.ok(single.selections[0].score>single.selections[0].style.lengthMil);
  const original=board();
  for(const [result,rootBoard] of [[single,b],[groupPreview(original,{kind:'group',connections:conns,viaPenaltyMil:80},rules),original]]){
    assert.equal(result.complete,true);assert.equal(result.scoring.objective,'SOFT');
    assert.equal(result.scoring.rightAnglePenaltyMil,24);assert.equal(result.scoring.bendPenaltyMil,1);
    for(const s of result.selections){
      assert.deepEqual(s.style,routeStyleScore(s.steps,{board:rootBoard,viaPenaltyMil:result.scoring.viaPenaltyMil}));
      assert.equal(s.score,s.style.scoreMil);
    }
    assert.equal(result.totalScore,Math.round(result.selections.reduce((sum,s)=>sum+s.score,0)*100)/100);
  }
});

test('计划按实际板续接：原生拆分仍算已写；乱序或剩余步骤失效时拒绝继续',()=>{
  const r=groupPreview(board(),{kind:'group',connections:conns},rules),doc={planHash:'0'.repeat(64),selections:r.selections};
  const steps=r.selections.flatMap(s=>s.steps);
  assert.equal(nextPlanStep(board(),doc,rules).position,1);
  assert.equal(nextPlanStep(put(board(),steps[0],0),doc,rules).position,2);
  const s=steps[0].parameters;assert.equal(steps[0].action,'create_segment');
  const mx=(s.x1+s.x2)/2,my=(s.y1+s.y2)/2,split={...board(),lines:[{...s,x2:mx,y2:my,id:'h1'},{...s,x1:mx,y1:my,id:'h2'}]};
  assert.equal(stepPresent(split,steps[0]),true);assert.equal(nextPlanStep(split,doc,rules).position,2);
  assert.equal(nextPlanStep(put(board(),steps[1],1),doc,rules).reason,'PLAN_OUT_OF_ORDER');
  const blocked={...board(),lines:[{net:'C',layerId:1,widthMil:8,x1:300,y1:400,x2:300,y2:600,id:'foreign'}]};
  const stale=nextPlanStep(blocked,doc,rules);assert.equal(stale.reason,'PLAN_NO_LONGER_LEGAL');assert.equal(stale.failedStep,0);
  assert.equal(nextPlanStep(steps.reduce(put,board()),doc,rules).done,true);
});

test('plan_step recognizes a uniquely created 24/12 via for a 24.0158/12.0078 request and checks its drill',()=>{
  const step={action:'create_via',parameters:{net:'A',x:250,y:500,diameterMil:24.0158,holeMil:12.0078}};
  const segment={action:'create_segment',parameters:{net:'A',layerId:1,x1:200,y1:500,x2:250,y2:500,widthMil:8,unit:'mil'}};
  const b=board();b.vias=[{id:'native-via',net:'A',x:250,y:500,diameterMil:24,holeMil:12}];
  const doc={planHash:'0'.repeat(64),selections:[{connection:'A',steps:[step,segment]}]};
  assert.equal(stepPresent(b,step),true);assert.equal(nextPlanStep(b,doc,rules).position,2);
  const bad=structuredClone(b);bad.vias[0].holeMil=10;assert.equal(stepPresent(bad,step),false);
  const rejected=nextPlanStep(bad,doc,rules);
  assert.equal(rejected.ok,false);assert.equal(rejected.reason,'PLAN_NO_LONGER_LEGAL');
  assert.deepEqual(rejected.failedRules,['VIA_GEOMETRY']);assert.equal(rejected.failedStep,0);
  bad.vias[0].holeMil=12;bad.vias[0].x+=.001;assert.equal(stepPresent(bad,step),false);
  bad.vias[0].x=250;bad.vias[0].net='OTHER';assert.equal(stepPresent(bad,step),false);
  assert.equal(nextPlanStep(bad,doc,rules).ok,false);
  b.vias.push({...b.vias[0],id:'duplicate-geometry'});assert.equal(stepPresent(b,step),false);
  assert.equal(nextPlanStep(b,doc,rules).ok,false);
  b.vias[1].id='native-via';assert.equal(stepPresent(b,step),false);
  assert.equal(nextPlanStep(b,doc,rules).ok,false);
  b.vias=[{...b.vias[0],id:''}];assert.equal(nextPlanStep(b,doc,rules).ok,false);
});

/* 声明了工程出口的网（F407 主控大多如此）：先补齐出口，换层从出口末端打孔；通孔端不再加过孔 */
function fanoutFixture(){
  const pads=[];
  for(let side=0;side<4;side++)for(let i=0;i<4;i++){const num=String(side*4+i+1),x=side<2?(side?600:400):470+i*20,y=side<2?470+i*20:(side===2?400:600);
    pads.push({k:'CORE:'+num,ref:'CORE',num,net:'SIGNAL_'+num,x,y,rx:x,ry:y,hw:18,hh:4,shape:'RECT',ang:side<2?0:90,through:false,layer:1});}
  const peer={k:'PORT:1',ref:'PORT',num:'1',net:'SIGNAL_1',x:150,y:550,rx:150,ry:550,hw:6,hh:6,shape:'RECT',ang:0,layer:12,through:true};
  const data={pads:[...pads,peer],lines:[],vias:[],outline:[0,0,'L',1400,0,1400,1400,0,1400,0,0]};
  const circuit={components:[{ref:'CORE',part:'f'},{ref:'PORT',part:'f'}],nets:pads.map(p=>({name:p.net,pins:[p.k.replace(':','.'),...(p.net===peer.net?['PORT.1']:[])]})),
    pcb:{layers:4,outline:data.outline,groundNets:[],connectors:[],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
      signalFanout:{mode:'outward',minExtensionMil:16,maxExtensionMil:120,stepMil:40,coreRefs:['CORE']}}};
  const b={copperLayers:4,outline:{path:data.outline,bbox:{x0:0,y0:0,x1:1400,y1:1400}},lines:[],vias:[],components:['CORE','PORT'].map(ref=>({ref,componentId:ref,
    x:ref==='CORE'?500:150,y:ref==='CORE'?500:550,rotationDeg:0,layerId:1,pads:data.pads.filter(p=>p.ref===ref).map(p=>({padNumber:p.num,net:p.net,x:p.rx,y:p.ry,
      w:p.hw*2,h:p.hh*2,hw:p.ang===90?p.hh:p.hw,hh:p.ang===90?p.hw:p.hh,rotationDeg:p.ang,through:p.through,layerId:p.layer}))}))};
  const R=bindFanoutRules(b,buildRules(circuit),data,circuit);
  return {board:b,rules:R,stems:R.fanoutBinding.plan.stems.filter(s=>s.net==='SIGNAL_1')};
}
test('出口未补齐时先报前置条件；补齐后从出口末端换层，通孔端直接接盘',()=>{
  const {board:b,rules:R,stems}=fanoutFixture(),c={net:'SIGNAL_1',from:{ref:'CORE',padNumber:'1'},to:{ref:'PORT',padNumber:'1'},layerChange:{layerId:2}};
  const pre=groupPreview(b,{kind:'group',connections:[c,{...c,id:'again'}]},R);
  assert.equal(pre.reason,'OUTWARD_FANOUT_PREREQUISITE');assert.deepEqual(pre.prerequisites[0].stems,['CORE:1']);
  const full={...b,lines:stems.flatMap(s=>s.parts.map(l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w,id:'stem'})))};
  const r=layerChangeCandidates(full,c,R);assert.ok(r.ok);
  const near=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1])<0.6,exit=stems[0].exit;
  for(const x of r.candidates){
    assert.equal(checkSteps(full,x.steps,R).ok,true);
    /* 起点就是出口末端：原地打孔，或在顶层转 45° 后再打孔 */
    const s=x.steps[0].parameters;
    assert.ok(x.steps[0].action==='create_via'?near([s.x,s.y],exit):s.layerId===1&&near([s.x1,s.y1],exit));
  }
  /* 至少有一个候选在通孔端直接接盘：只用一个过孔，末段在换层层上两端锚定 */
  const direct=r.candidates.find(x=>x.vias===1&&x.steps.at(-1).parameters.layerId===2);
  assert.ok(direct);assert.equal(direct.steps.at(-1).parameters.anchorMode,'both');
});

test('工程声明的平面层拒绝新走线，换层候选也不使用该层；过孔贯穿不受限',async()=>{
  const {checkSegment,checkVia}=await import('../../02-pcb-generator/assets/runtime/interactive/guard.mjs');
  const R=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,layers:4,planeLayers:[15]});
  const b={...board(),copperLayers:4};
  const seg={net:'A',layerId:15,x1:200,y1:500,x2:300,y2:500,widthMil:8};
  assert.ok(checkSegment(b,seg,R,{anchor:'none'}).checks.some(c=>c.rule==='PLANE_LAYER_RESERVED'&&c.status==='FAIL'));
  const l16=checkSegment(b,{...seg,layerId:16},R,{anchor:'none'}).checks.find(c=>c.rule==='PLANE_LAYER_RESERVED');
  assert.equal(l16.status,'PASS');
  assert.equal(layerChangeCandidates(b,conn('B','B1','B2',{layerChange:{layerId:15}}),R).reason,'PLANE_LAYER_RESERVED');
  assert.ok(layerChangeCandidates(b,conn('B','B1','B2',{layerChange:{layerId:16}}),R).ok);
  assert.equal(checkVia(b,{net:'B',x:500,y:400,diameterMil:24,holeMil:12},R).checks.some(c=>c.rule==='PLANE_LAYER_RESERVED'),false);
});

test('group / plan_step 请求字段有界',()=>{
  assert.doesNotThrow(()=>validateSuggestRequest({kind:'group',connections:conns,count:3,viaPenaltyMil:80,searchBudget:{maxCombinations:500}}));
  assert.doesNotThrow(()=>validateSuggestRequest({kind:'group',connections:[conns[0]]}));
  assert.throws(()=>validateSuggestRequest({kind:'group',connections:[]}),/1\.\.8/);
  assert.throws(()=>validateSuggestRequest({kind:'group',connections:[conns[0],{...conns[1],via:true}]}),/仅接受/);
  assert.throws(()=>validateSuggestRequest({kind:'group',connections:[conns[0],conns[0]]}),/重复/);
  assert.throws(()=>validateSuggestRequest({kind:'group',connections:[conns[0],conn('B','B1','B2',{layerChange:{layerId:2,viaDiameterMil:10,viaHoleMil:12}})]}),/外径/);
  assert.throws(()=>validateSuggestRequest({kind:'path',net:'A',from:{x:1,y:1},to:{x:2,y:2},connections:conns}),/仅供 group/);
  assert.throws(()=>validateSuggestRequest({kind:'group',connections:conns,searchBudget:{maxShapes:5}}),/maxCombinations/);
  assert.doesNotThrow(()=>validateSuggestRequest({kind:'plan_step',plan:'x.json'}));
  assert.throws(()=>validateSuggestRequest({kind:'plan_step',plan:'x.json',count:2}),/只接受/);
});

test('计划文件绑定哈希；逐步动作只含一个对象并绑定当前版本',()=>{
  const taskId='group-plan-unit-test',dir=taskDirs(taskId).base;
  try{
    const r=groupPreview(board(),{kind:'group',connections:conns},rules);
    const {file,doc}=writeGroupPlan(taskId,{revision:5,geometryHash:'a'.repeat(64),request:{kind:'group',connections:conns},selections:r.selections});
    assert.equal(readGroupPlan(taskId,file).doc.planHash,doc.planHash);
    assert.throws(()=>readGroupPlan(taskId,'05-tests/interactive/budget.test.mjs'),/本任务/);
    const next=nextPlanStep(board(),doc,rules),state={attemptId:'attempt-0003',revision:5};
    const a=planStepAction({taskId,taskFile:'t.json',state,board:board(),next});
    assert.equal(a.actionRequest.action,next.step.action);assert.equal(a.actionRequest.observedRevision,5);
    assert.doesNotThrow(()=>validateActionRequest(a.actionRequest));assert.ok(fs.existsSync(a.actionRequestFile));
    assert.equal(planStepAction({taskId,taskFile:'t.json',state,board:board(),next:{ok:true,done:true}}),null);
    const t=JSON.parse(fs.readFileSync(file,'utf8'));t.selections[0].steps[0].parameters.x1+=1;fs.writeFileSync(file,JSON.stringify(t));
    assert.throws(()=>readGroupPlan(taskId,file),/修改/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
