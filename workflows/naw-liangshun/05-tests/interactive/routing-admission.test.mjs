import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRules,checkSegment,checkVia,endpointAnchored} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules,fanoutProgress} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {netConnectivity} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import {pathCandidates,validateCustomPath} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {candidateAction} from '../../02-pcb-generator/assets/runtime/interactive/suggest-actions.mjs';
import {planPlacementEscapes,placementPreservesEscapes} from '../../02-pcb-generator/assets/runtime/scripts/pcb-placement-escapes.mjs';
import {verifyFanoutLines,requiredFanoutParts,fanoutSignature} from '../../02-pcb-generator/assets/runtime/scripts/pcb-outward-fanout.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';

const failed=r=>r.checks.filter(c=>c.status==='FAIL').map(c=>c.rule);
const line=l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w});
function fixture(){
  const pads=[];
  for(let side=0;side<4;side++)for(let i=0;i<4;i++){
    const num=String(side*4+i+1),x=side<2?(side?600:400):470+i*20,y=side<2?470+i*20:(side===2?400:600);
    pads.push({k:'CORE:'+num,ref:'CORE',num,net:'SIGNAL_'+num,x,y,rx:x,ry:y,hw:18,hh:4,shape:'RECT',ang:side<2?0:90,through:false,layer:1});
  }
  const peer={k:'PORT:1',ref:'PORT',num:'1',net:'SIGNAL_1',x:150,y:550,rx:150,ry:550,hw:6,hh:6,shape:'RECT',ang:0,layer:12,through:true};
  const data={pads:[...pads,peer],lines:[],vias:[],outline:[0,0,'L',1400,0,1400,1400,0,1400,0,0]};
  const circuit={components:[{ref:'CORE',part:'fixture'},{ref:'PORT',part:'fixture'}],
    nets:pads.map(p=>({name:p.net,pins:[p.k.replace(':','.'),...(p.net===peer.net?['PORT.1']:[])]})),
    pcb:{layers:4,outline:data.outline,groundNets:[],connectors:[],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
      signalFanout:{mode:'outward',minExtensionMil:16,maxExtensionMil:120,stepMil:40,coreRefs:['CORE']}}};
  const board={copperLayers:4,outline:{path:data.outline,bbox:{x0:0,y0:0,x1:1400,y1:1400}},lines:[],vias:[],components:['CORE','PORT'].map(ref=>({
    ref,componentId:ref,x:ref==='CORE'?500:150,y:ref==='CORE'?500:550,rotationDeg:0,layerId:1,
    pads:data.pads.filter(p=>p.ref===ref).map(p=>({padNumber:p.num,net:p.net,x:p.rx,y:p.ry,w:p.hw*2,h:p.hh*2,
      hw:p.ang===90?p.hh:p.hw,hh:p.ang===90?p.hw:p.hh,rotationDeg:p.ang,through:p.through,layerId:p.layer}))}))};
  const rules=bindFanoutRules(board,buildRules(circuit),data,circuit),plan=rules.fanoutBinding.plan;
  return {board,rules,data,circuit,plan,stem:line(plan.stems[0].parts[0])};
}

function groundReservationFixture(layer=1){
  const nativePads=[['DATA_A','DATA',100,800],['DATA_B','DATA',800,800],['GROUND','RETURN',300,300]].map(([ref,net,x,y])=>({
    k:ref+':1',ref,num:'1',net,x,y,rx:x,ry:y,hw:10,hh:6,shape:'RECT',ang:0,through:false,layer:ref==='GROUND'?layer:1}));
  const data={pads:nativePads,lines:[],vias:[]},outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
  const circuit={components:nativePads.map(p=>({ref:p.ref,part:'fixture'})),
    nets:[{name:'DATA',pins:['DATA_A.1','DATA_B.1']},{name:'RETURN',pins:['GROUND.1']}],
    pcb:{layers:4,outline,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
      groundAccess:{widthMil:8,minExtensionMil:120,maxExtensionMil:160,stepMil:20}}};
  const board={copperLayers:4,outline:{path:outline,bbox:{x0:0,y0:0,x1:1000,y1:1000}},lines:[],vias:[],
    components:nativePads.map(p=>({ref:p.ref,componentId:p.ref,x:p.x,y:p.y,rotationDeg:0,layerId:p.layer,
      pads:[{padNumber:'1',net:p.net,x:p.x,y:p.y,w:20,h:12,hw:10,hh:6,rotationDeg:0,through:false,layerId:p.layer}]}))};
  const rules=bindFanoutRules(board,buildRules(circuit),data,circuit);
  assert.equal(rules.fanoutBinding.ok,true,JSON.stringify(rules.fanoutBinding));
  return {board,rules,plan:rules.fanoutBinding.groundAccessPlan};
}

for(const [padLayer,through,traceLayer,blocked] of [[1,false,2,false],[2,false,1,false],[1,false,1,true],[2,false,2,true],
  [1,false,15,false],[15,false,15,true],[12,false,16,true],[1,true,2,true]]){
  test(`铜层净空：pad=${padLayer},through=${through},trace=${traceLayer} => ${blocked?'拒绝':'放行'}`,()=>{
    const repro=JSON.parse(fs.readFileSync('runtime/evidence/interactive-f407-next-20261030a/cross-layer-guard-reproduction.json'));
    const p=repro.board.components[2].pads[0];p.layerId=padLayer;p.through=through;repro.segment.layerId=traceLayer;
    const r=checkSegment(repro.board,repro.segment,buildRules());assert.equal(r.ok,!blocked,JSON.stringify(failed(r)));
    assert.equal(r.padConflicts.length>0,blocked);
  });
}
test('异层贴片不能充当连接锚点；通孔和layer12可以',()=>{
  const {board}=fixture();const p=board.components[0].pads[0];
  assert.equal(endpointAnchored(p.x,p.y,p.net,board,2),null);
  assert.equal(netConnectivity({...board,lines:[{net:p.net,layerId:2,x1:p.x,y1:p.y,x2:150,y2:550,widthMil:8}]},p.net).connected,false);
  p.layerId=12;assert.equal(endpointAnchored(p.x,p.y,p.net,board,2)?.kind,'pad');
  p.layerId=1;p.through=true;assert.equal(endpointAnchored(p.x,p.y,p.net,board,16)?.kind,'pad');
});
test('未知焊盘层不能作为锚点、不能冒充已连接、不能静默忽略障碍',()=>{
  const repro=JSON.parse(fs.readFileSync('runtime/evidence/interactive-f407-next-20261030a/cross-layer-guard-reproduction.json'));
  delete repro.board.components[2].pads[0].layerId;
  assert.ok(checkSegment(repro.board,repro.segment,buildRules()).padConflicts.some(c=>c.reason==='UNKNOWN_PAD_LAYER'));
  const p=repro.board.components[0].pads[0];p.through=false;delete p.layerId;
  assert.equal(endpointAnchored(p.x,p.y,p.net,repro.board,2),null);
});
test('通孔过孔仍避让顶面贴片，即使正在走底层',()=>{
  const repro=JSON.parse(fs.readFileSync('runtime/evidence/interactive-f407-next-20261030a/cross-layer-guard-reproduction.json'));
  assert.equal(checkVia(repro.board,{net:'SIG',x:100,y:100,diameterMil:24,holeMil:12},buildRules()).ok,false);
});
test('候选和自定义在无关异面贴片下给出相同合法结论',()=>{
  const repro=JSON.parse(fs.readFileSync('runtime/evidence/interactive-f407-next-20261030a/cross-layer-guard-reproduction.json'));
  const req={net:'SIG',from:{ref:'A',padNumber:'1'},to:{ref:'B',padNumber:'1'}};
  const c=pathCandidates(repro.board,req,buildRules(),{layerId:2});assert.equal(c.candidates[0].id,'straight');
  assert.equal(validateCustomPath(repro.board,{net:'SIG',segments:c.candidates[0].segments},buildRules()).ok,true);
});
test('工程声明出口却无实际绑定计划时，动作和候选均停止',()=>{
  const {board,stem,circuit}=fixture(),rules=buildRules(circuit);
  assert.ok(failed(checkSegment(board,stem,rules,{anchor:'start'})).includes('OUTWARD_FANOUT_PLAN'));
  assert.equal(pathCandidates(board,{net:stem.net,from:{ref:'CORE',padNumber:'1'},to:{ref:'PORT',padNumber:'1'}},rules).reason,'OUTWARD_FANOUT_PLAN');
});
test('出口先逐段推进；不足最小出口后转弯、打孔、改层被拒',()=>{
  const {board,rules,stem}=fixture(),short={...stem,x2:380},partial={...board,lines:[short]};
  assert.equal(checkSegment(board,short,rules,{anchor:'start'}).ok,true);
  const bend={...stem,x1:380,x2:350,y2:450};
  assert.ok(failed(checkSegment(partial,bend,rules,{anchor:'start'})).includes('OUTWARD_FANOUT_SEQUENCE'));
  assert.ok(failed(checkVia(partial,{net:stem.net,x:380,y:470,diameterMil:24,holeMil:12},rules)).includes('OUTWARD_FANOUT_SEQUENCE'));
  assert.ok(failed(checkSegment(partial,{...bend,layerId:2},rules,{anchor:'none'})).includes('OUTWARD_FANOUT_SEQUENCE'));
});
test('完整出口准入、实际覆盖与最终验收完全一致；缺桥或不足宽度均失败',()=>{
  const {board,rules,stem,plan}=fixture();assert.equal(checkSegment(board,stem,rules,{anchor:'start'}).ok,true);
  const full={...board,lines:[stem]};assert.equal(fanoutProgress(full,rules,stem.net).missing.length,0);
  assert.equal(verifyFanoutLines(plan,full.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil}))).ok,true);
  const bend={...stem,x1:stem.x2,y1:stem.y2,x2:stem.x2,y2:550};
  assert.equal(checkSegment(full,bend,rules,{anchor:'start'}).ok,true);
  for(const l of [{...stem,x1:stem.x1-1},{...stem,widthMil:6},{...stem,layerId:2}])
    assert.equal(fanoutProgress({...board,lines:[l]},rules,stem.net).missing.length,1);
});
test('minimum coverage permits a turn without an unused preferred tail in every orientation',()=>{
  for(const angle of [0,45,90,135,180,225,270,315]){
    const r=angle*Math.PI/180,dx=Math.cos(r),dy=Math.sin(r);
    const l={net:'RENAMED_DATA',layer:2,w:8,x1:500,y1:500,x2:500+138*dx,y2:500+138*dy};
    const stem={pad:'RENAMED_CORE:27',net:l.net,kind:'SIGNAL_STEM',extensionMil:120,parts:[l]};
    const plan={enabled:true,options:{minExtensionMil:16,maxExtensionMil:120},stems:[stem],unplanned:[]};
    const required=requiredFanoutParts(plan,stem)[0];
    const branch={...l,x1:required.x2,y1:required.y2,x2:required.x2-30*dy,y2:required.y2+30*dx};
    const proof=verifyFanoutLines(plan,[required,branch]);
    assert.equal(proof.ok,true,JSON.stringify(proof));
    assert.ok(Math.abs(proof.checks[0].requiredMil-34)<1e-6);
    assert.equal(proof.checks[0].preferredCovered,false);
    const short={...required,x2:required.x2-dx,y2:required.y2-dy};
    assert.equal(verifyFanoutLines(plan,[short]).ok,false);
    const early={...branch,x1:branch.x1-dx,y1:branch.y1-dy,x2:branch.x2-dx,y2:branch.y2-dy};
    assert.equal(verifyFanoutLines(plan,[l,early]).ok,false);
    assert.equal(verifyFanoutLines(plan,[required],[{net:l.net,x:short.x2,y:short.y2}]).ok,false);
    for(const offset of [.5,5]){
      const via={net:l.net,x:short.x2-dy*offset,y:short.y2+dx*offset,diameterMil:24,holeMil:12};
      assert.equal(verifyFanoutLines(plan,[l],[via]).ok,false);
    }
    assert.notEqual(fanoutSignature(plan),fanoutSignature({...plan,options:{...plan.options,minExtensionMil:17}}));
  }
});
test('placement reserves the minimum while candidates retain a preferred length',()=>{
  const {data,circuit,board,rules,stem}=fixture(),reservation=planPlacementEscapes(data,circuit);
  const pad={k:'NEW_PART:1',ref:'NEW_PART',num:'1',net:'OTHER',x:300,y:470,hw:4,hh:4,shape:'RECT',ang:0,through:false,layer:1};
  assert.equal(placementPreservesEscapes([pad],reservation),true);
  assert.equal(placementPreservesEscapes([{...pad,x:375}],reservation),false);
  const c=pathCandidates(board,{net:stem.net,from:{ref:'CORE',padNumber:'1'},to:{ref:'PORT',padNumber:'1'}},rules).candidates[0];
  assert.ok(c.lengthMil>c.requiredMil);
  assert.equal(c.lengthMil,c.segments.reduce((n,l)=>n+Math.hypot(l.x2-l.x1,l.y2-l.y1),0));
});
test('minimum outlet is shared by incremental admission, final proof and actual routing launch',()=>{
  const {board,rules,plan,stem}=fixture(),s=plan.stems.find(s=>s.net===stem.net);
  const q=requiredFanoutParts(plan,s)[0],required=line(q),partial={...board,lines:[required]};
  const bend={...required,x1:required.x2,y1:required.y2,x2:required.x2,y2:550};
  assert.equal(fanoutProgress(partial,rules,stem.net).missing.length,0);
  assert.equal(checkSegment(partial,bend,rules,{anchor:'start'}).ok,true);
  assert.deepEqual(fanoutProgress(partial,rules,stem.net).stems.find(s=>s.net===stem.net).exit,[required.x2,required.y2]);
  assert.equal(validateCustomPath(board,{net:stem.net,segments:[required,bend,{...required,x1:bend.x2,y1:bend.y2,x2:150,y2:550}]},rules).ok,true);
  const other={net:'OTHER',layerId:1,x1:300,y1:430,x2:300,y2:510,widthMil:8};
  assert.ok(!failed(checkSegment(board,other,rules,{anchor:'none'})).includes('OUTWARD_FANOUT_RESERVATION'));
  const protectedCross={...other,x1:375,x2:375};
  assert.ok(failed(checkSegment(board,protectedCross,rules,{anchor:'none'})).includes('OUTWARD_FANOUT_RESERVATION'));
  const candidates=pathCandidates(partial,{net:stem.net,from:{ref:'CORE',padNumber:'1'},to:{ref:'PORT',padNumber:'1'}},rules);
  assert.equal(candidates.from.x,required.x2);
});
test('a covered stem does not permit an early branch or via',()=>{
  const {board,rules,stem,plan}=fixture();
  const full={...board,lines:[stem]};
  const start=[stem.x1,stem.y1],end=[stem.x2,stem.y2];
  const len=Math.hypot(end[0]-start[0],end[1]-start[1]);
  const u=[(end[0]-start[0])/len,(end[1]-start[1])/len],n=[-u[1],u[0]];
  const at=d=>[start[0]+u[0]*d,start[1]+u[1]*d];
  const early=at(20),late=at(len-5);
  const branch=p=>({...stem,x1:p[0],y1:p[1],x2:p[0]+n[0]*30,y2:p[1]+n[1]*30});
  assert.ok(failed(checkSegment(full,branch(early),rules,{anchor:'none'})).includes('OUTWARD_FANOUT_EARLY_BRANCH'));
  assert.ok(failed(checkVia(full,{net:stem.net,x:early[0],y:early[1],diameterMil:24,holeMil:12},rules)).includes('OUTWARD_FANOUT_EARLY_BRANCH'));
  const native=[stem,branch(early)].map(l=>({...l,layer:l.layerId,w:l.widthMil}));
  assert.equal(verifyFanoutLines(plan,native).ok,false);
  assert.equal(fanoutProgress({...full,lines:[stem,branch(early)]},rules,stem.net).missing.length,1);
  assert.equal(verifyFanoutLines(plan,[stem,branch(late)].map(l=>({...l,layer:l.layerId,w:l.widthMil}))).ok,true);
  assert.equal(verifyFanoutLines(plan,[{...stem,layer:stem.layerId,w:stem.widthMil}],[{net:stem.net,x:early[0],y:early[1]}]).ok,false);
});
test('出口预留保护异网同层和贯穿过孔；允许不占铜的另一层走线',()=>{
  const {board,rules,stem}=fixture();board.components[1].pads.push({padNumber:'2',net:'OTHER',x:375,y:430,hw:5,hh:5,through:true,layerId:12});
  // The layout changed: rebind to the actual fixture before evaluating the new net.
  const f=fixture();f.board.components[1].pads.push(...board.components[1].pads.slice(1));
  f.data.pads.push({k:'PORT:2',ref:'PORT',num:'2',net:'OTHER',x:375,y:430,rx:375,ry:430,hw:5,hh:5,shape:'RECT',ang:0,through:true,layer:12});
  f.circuit.nets.push({name:'OTHER',pins:['PORT.2']});const R=bindFanoutRules(f.board,buildRules(f.circuit),f.data,f.circuit);
  const cross={net:'OTHER',layerId:1,x1:375,y1:430,x2:375,y2:510,widthMil:8};
  assert.ok(failed(checkSegment(f.board,cross,R,{anchor:'start'})).includes('OUTWARD_FANOUT_RESERVATION'));
  assert.equal(checkSegment(f.board,{...cross,layerId:2},R,{anchor:'start'}).ok,true);
  assert.ok(failed(checkVia(f.board,{net:'OTHER',x:375,y:stem.y1,diameterMil:24,holeMil:12},R)).includes('OUTWARD_FANOUT_RESERVATION'));
});
test('合法候选提供单段出脚动作，不需要抄坐标，也不假称整网接通',()=>{
  const {board,rules,stem}=fixture(),r=pathCandidates(board,{net:stem.net,from:{ref:'CORE',padNumber:'1'},to:{ref:'PORT',padNumber:'1'}},rules);
  assert.equal(r.candidates.length,1);assert.equal(r.candidates[0].goal,'COMPLETE_REQUIRED_OUTWARD_STEM');
  const request=candidateAction({taskId:'test',state:{attemptId:'attempt-0001',revision:0},board,kind:'path',candidate:r.candidates[0]});
  assert.equal(request.action,'create_segment');assert.equal(request.parameters.anchorMode,'start');
  assert.equal(netConnectivity({...board,lines:[stem]},stem.net).connected,false);
});
test('路径模拟按执行顺序累计出口覆盖；提前转弯的自定义不能借未来铜箔过关',()=>{
  const {board,rules,stem}=fixture(),bend={...stem,x1:stem.x2,y1:stem.y2,x2:stem.x2,y2:550};
  const end={...stem,x1:bend.x2,y1:bend.y2,x2:150,y2:550};
  assert.equal(validateCustomPath(board,{net:stem.net,segments:[stem,bend,end]},rules).ok,true);
  const short={...stem,x2:380},early={...bend,x1:380};
  assert.equal(validateCustomPath(board,{net:stem.net,segments:[short,early]},rules).ok,false);
});
test('GND接入预留即使未启用signalFanout也绑定并阻止信号铜侵占',()=>{
  const f=fixture(),circuit=structuredClone(f.circuit);
  circuit.pcb.signalFanout=false;circuit.pcb.groundNets=['RETURN'];
  circuit.pcb.groundAccess={widthMil:8,minExtensionMil:24,maxExtensionMil:64,stepMil:8};
  circuit.components.push({ref:'GND_PART',part:'fixture'});
  circuit.nets.push({name:'RETURN',pins:['GND_PART.1']});
  f.data.pads.push({k:'GND_PART:1',ref:'GND_PART',num:'1',net:'RETURN',x:550,y:550,rx:550,ry:550,hw:10,hh:6,shape:'RECT',ang:0,through:false,layer:1});
  f.board.components.push({ref:'GND_PART',componentId:'GND_PART',x:550,y:550,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'RETURN',x:550,y:550,w:20,h:12,hw:10,hh:6,rotationDeg:0,through:false,layerId:1}]});
  f.board={...f.board,outline:{path:circuit.pcb.outline,bbox:{x0:0,y0:0,x1:1400,y1:1400}}};
  const rules=bindFanoutRules(f.board,buildRules(circuit),f.data,circuit);
  assert.equal(rules.signalFanout,false);assert.equal(rules.groundAccess.widthMil,8);assert.equal(rules.fanoutBinding.ok,true,JSON.stringify(rules.fanoutBinding));
  assert.ok(Array.isArray(rules.fanoutBinding.groundAccessPlan?.access)&&rules.fanoutBinding.groundAccessPlan.access.length>0,JSON.stringify(rules.fanoutBinding));
  const part=rules.fanoutBinding.groundAccessPlan.access[0].parts[0];
  const conflict={net:'DATA',layerId:part.layer,x1:part.x1,y1:part.y1,x2:part.x2,y2:part.y2,widthMil:8};
  const result=checkSegment(f.board,conflict,rules);assert.equal(result.ok,false);
  assert.ok(result.checks.some(c=>c.rule==='GROUND_ACCESS_RESERVATION'&&c.status==='FAIL'));
});
for(const layer of [1,2])for(const layerId of [undefined,1,2,15,16]){
  test(`through via protects ground corridor on layer ${layer} regardless of layerId=${layerId}`,()=>{
    const {board,rules,plan}=groundReservationFixture(layer),part=plan.access[0].parts[0];
    const via={net:'DATA',x:(part.x1+part.x2)/2,y:(part.y1+part.y2)/2,diameterMil:24,holeMil:12,
      ...(layerId===undefined?{}:{layerId})};
    const result=checkVia(board,via,rules);
    assert.deepEqual(result.conflicts,[],JSON.stringify(result.conflicts));
    assert.ok(failed(result).includes('GROUND_ACCESS_RESERVATION'),JSON.stringify(result));
    const away=checkVia(board,{...via,y:via.y+100},rules);
    assert.equal(away.ok,true,JSON.stringify(away));
  });
}
test('ground corridor stays layer-local for tracks while its reserved via blocks every copper layer',()=>{
  const {board,rules,plan}=groundReservationFixture(),part=plan.access[0].parts[0],via=plan.vias[0];
  const x=(part.x1+part.x2)/2,y=(part.y1+part.y2)/2;
  const crossing={net:'DATA',layerId:2,x1:x,y1:y-20,x2:x,y2:y+20,widthMil:8};
  assert.equal(checkSegment(board,crossing,rules,{anchor:'none'}).ok,true);
  assert.ok(failed(checkSegment(board,{...crossing,layerId:1},rules,{anchor:'none'})).includes('GROUND_ACCESS_RESERVATION'));
  for(const layerId of [1,2,15,16]){
    const landing={net:'DATA',layerId,x1:via.x,y1:via.y-20,x2:via.x,y2:via.y+20,widthMil:8};
    const result=checkSegment(board,landing,rules,{anchor:'none'});
    assert.deepEqual(result.conflicts,[]);assert.deepEqual(result.padConflicts,[]);
    assert.ok(failed(result).includes('GROUND_ACCESS_RESERVATION'),JSON.stringify(result));
  }
});
test('reserved ground landing enforces via spacing beyond the corridor and allows its own net',()=>{
  const {board,rules,plan}=groundReservationFixture(),via=plan.vias[0];
  const near={net:'DATA',x:via.x,y:via.y+24,diameterMil:24,holeMil:12};
  assert.ok(failed(checkVia(board,near,rules)).includes('GROUND_ACCESS_RESERVATION'));
  assert.equal(checkVia(board,{...near,net:'RETURN'},{...rules,gndByPour:false}).ok,true);
});
test('signal stem reservations also treat vias as spanning all layers',()=>{
  const {board,rules,stem,plan}=fixture();
  const q=requiredFanoutParts(plan,plan.stems.find(s=>s.net===stem.net))[0];
  for(const layerId of [undefined,1,2,15,16]){
    const via={net:'SIGNAL_2',x:(q.x1+q.x2)/2,y:(q.y1+q.y2)/2,diameterMil:24,holeMil:12,
      ...(layerId===undefined?{}:{layerId})};
    assert.ok(failed(checkVia(board,via,rules)).includes('OUTWARD_FANOUT_RESERVATION'));
  }
});
test('布局或项目选项改变使出口绑定失效；未知核心不能乐观缺省',()=>{
  const {board,rules,stem,data,circuit}=fixture(),changed=structuredClone(board);changed.components[0].x++;
  assert.equal(fanoutProgress(changed,rules,stem.net).ok,false);
  assert.equal(fanoutProgress(board,{...rules,signalFanout:{...rules.signalFanout,maxExtensionMil:80}},stem.net).ok,false);
  circuit.pcb.signalFanout.coreRefs=['MISSING'];assert.equal(bindFanoutRules(board,buildRules(circuit),data,circuit).fanoutBinding.ok,false);
});
test('reservation binding retains complete project options and an independent exact-native pad snapshot',()=>{
  const {data,circuit,rules}=fixture(),binding=rules.fanoutBinding;
  assert.deepEqual(JSON.parse(binding.projectOptionsKey),circuit.pcb);
  assert.deepEqual(binding.nativePads,data.pads);
  const before=structuredClone(binding.nativePads);
  data.pads[0].x+=.04;data.pads[0].hw++;
  assert.deepEqual(binding.nativePads,before);
});
test('工程显式局部例外保留；通用入口不强迫不存在的出口',()=>{
  const {board,data,circuit,stem}=fixture();circuit.pcb.signalFanout.exceptions=[{pad:'CORE.1',reason:'local clock connection'}];
  const rules=bindFanoutRules(board,buildRules(circuit),data,circuit);
  assert.equal(fanoutProgress(board,rules,stem.net).missing.length,0);
  assert.equal(checkSegment(board,{...stem,x2:370,y2:440},rules,{anchor:'start'}).ok,true);
});
test('frozen AI F407: minimum coverage agrees with the independent final proof',()=>{
  // The working copy can be edited by a human in EDA. Regress against its frozen failure/partial version.
  const file='output/history/interactive-stm32f407-route-20261030f/partial-1793321650965-2c3a5cf7/pcb/PCB1.epcb2',data=nativePcbGeometry(file);
  const constraints=JSON.parse(fs.readFileSync('tasks/agent/interactive-stm32f407-layout-20261028c-constraints.json'));
  const source=JSON.parse(fs.readFileSync('runtime/interactive/interactive-stm32f407-route-20261030f/evidence/source-contract.json'));
  const circuit={...source,pcb:constraints.pcb||constraints};const expected=planPlacementEscapes(data,circuit);
  const board={copperLayers:4,outline:{path:circuit.pcb.outline},components:[],lines:data.lines.map(line),vias:[]};
  const rules=bindFanoutRules(board,buildRules(constraints),data,circuit);
  assert.equal(rules.fanoutBinding.plan.signature,expected.report.outwardFanout.signature);
  const nets=['$1N15415','PA1','PA5','PA7','PB1','PF11','PG5','PG7','PC6'];
  for(const net of nets){
    const p=fanoutProgress(board,rules,net),proof=verifyFanoutLines(expected.report.outwardFanout,data.lines,data.vias);
    assert.deepEqual(p.missing.map(c=>c.pad),proof.checks.filter(c=>c.net===net&&!c.ok).map(c=>c.pad));
    for(const c of p.missing)assert.ok(c.coveredMil<c.requiredMil||c.earlyBranches.length,net);
    const noCopper=fanoutProgress({...board,lines:board.lines.filter(l=>l.net!==net)},rules,net);
    assert.ok(noCopper.missing.length>0,net);
  }
});
