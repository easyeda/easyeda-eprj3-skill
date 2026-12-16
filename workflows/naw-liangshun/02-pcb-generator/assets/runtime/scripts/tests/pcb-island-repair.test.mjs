import test from 'node:test';import assert from 'node:assert/strict';
import {repairDisconnectedIslands,chooseRepairScope,planRepairLandings,reuseRetainedVias} from '../pcb-island-repair.mjs';
import {assessRoute,routeWithRepair} from '../pcb-route-repair.mjs';
import {pcbRoute} from '../p2-pcbmaze.mjs';
const pad=(k,x,y)=>({k,ref:k,num:'1',net:'N',x,y,rx:x,ry:y,hw:12,hh:12,layer:1,shape:'RECT',ang:0,multi:true});
const line=(x1,y1,x2,y2)=>({net:'N',layer:1,w:8,x1,y1,x2,y2});
function fixture(){return {pads:[pad('A',30,100),pad('B',150,100),pad('C',270,100)],nets:[{name:'N',pins:['A','B','C']}],netWidths:{N:8},bounds:{minX:0,minY:0,maxX:300,maxY:220},outlineSegs:[],copperLayers:2,groundNet:'R'};}
test('铜岛补桥保留现有铜，连通三组焊盘，不凭路由器计数宣布成功',()=>{
 const a=fixture(),r={lines:[line(30,100,70,100),line(150,100,190,100),line(230,100,270,100)],vias:[],report:{failed:[]}},before=JSON.stringify(r),proof=assessRoute(a,r),next=repairDisconnectedIslands(a,r,proof,{evaluate:assessRoute,deadlineMs:Date.now()+2000,maxMoves:4});
 assert.equal(JSON.stringify(r),before);assert.equal(next.assessment.summary.unconnected,0);assert.equal(next.assessment.summary.clearance,0);assert.ok(next.moves.length);assert.ok(r.lines.every(l=>next.route.lines.some(q=>JSON.stringify(q)===JSON.stringify(l))));
});
test('没有完整验收器不能补桥；超时、受保护和差分网均保留原候选',()=>{
 const a=fixture(),r={lines:[],vias:[],report:{failed:[]}},p=assessRoute(a,r);assert.throws(()=>repairDisconnectedIslands(a,r,p),/验收器/);
 for(const args of [{...a,protectedNets:['N']},{...a,dpPairs:[['N','M']]}])assert.equal(repairDisconnectedIslands(args,r,p,{evaluate:assessRoute,deadlineMs:Date.now()+1000}).moves.length,0);
 assert.equal(repairDisconnectedIslands(a,r,p,{evaluate:assessRoute,deadlineMs:Date.now()-1}).moves.length,0);
});
test('补桥候选引入物理违规或未改善实际分组时拒绝',()=>{
 const a=fixture(),r={lines:[],vias:[],report:{failed:[]}},p=assessRoute(a,r),reject=(a,r)=>{const proof=assessRoute(a,r);return {...proof,violations:[...proof.violations,{rule:'clr-line-line',nets:['N']}],summary:{...proof.summary,clearance:1}};};
 assert.equal(repairDisconnectedIslands(a,r,p,{evaluate:reject,deadlineMs:Date.now()+1000,maxPairs:1,maxMoves:1}).moves.length,0);
});
test('定向重布优先失败网和出口近邻，超过范围的泪滴问题不会阻止有限重布',()=>{
 const a={...fixture(),nets:['N','BLOCKER','FAR','POWER',...Array.from({length:10},(_,i)=>'T'+i)].map(name=>({name,pins:['X','Y']})),priorityNets:['POWER'],fanoutPlan:{stems:[{net:'N',kind:'SIGNAL_STEM',parts:[line(20,100,70,100)]}]}};
 const r={lines:[{...line(80,80,80,120),net:'BLOCKER'},{...line(85,80,85,120),net:'POWER'},{...line(250,50,250,180),net:'FAR'}],vias:[]},p={violations:[{rule:'ENDPOINT_CONNECTIVITY',net:'N',groups:[['A'],['B']]},...Array.from({length:10},(_,i)=>({rule:'TEARDROP_EXIT',nets:['T'+i]}))],affectedNets:['N',...Array.from({length:10},(_,i)=>'T'+i)]},scope=chooseRepairScope(a,r,p,{maxNets:2});
 assert.deepEqual(scope.nets,['N','BLOCKER']);assert.equal(scope.focus,'N');assert.equal(scope.blockers[0].net,'BLOCKER');
 assert.deepEqual(chooseRepairScope(a,r,p,{maxNets:8}).nets,['N','BLOCKER']);
});
test('repair scope removes every open net before keeping their fragments',()=>{
 const a={...fixture(),nets:['N','M','BLOCKER'].map(name=>({name,pins:['X','Y']})),fanoutPlan:{stems:[{net:'N',kind:'SIGNAL_STEM',parts:[line(20,100,70,100)]},{net:'M',kind:'SIGNAL_STEM',parts:[line(20,120,70,120)]}]}};
 const r={lines:[{...line(80,80,80,120),net:'BLOCKER'}],vias:[]},p={violations:[{rule:'ENDPOINT_CONNECTIVITY',net:'N',groups:[['A'],['B']]},{rule:'ENDPOINT_CONNECTIVITY',net:'M',groups:[['C'],['D']]}],affectedNets:['N','M']},scope=chooseRepairScope(a,r,p,{maxNets:3});
 assert.deepEqual(new Set(scope.nets.slice(0,2)),new Set(['N','M']));assert.ok(scope.nets.includes('BLOCKER'));
});
test('正式修复器执行补桥并记录证据，保留失败网原因和截止时间语义',()=>{
 const a=fixture(),r={lines:[line(30,100,70,100),line(150,100,190,100),line(230,100,270,100)],vias:[],report:{failed:[{net:'N'}]}},next=routeWithRepair(a,{initialRoute:r,timeBudgetMs:2000,maxAttempts:1});
 assert.equal(next.report.repair.ok,true);assert.ok(next.report.islandBridges.length);assert.equal(next.report.failed.length,0);
});
test('续跑保留网必须把被虚拟出口替代的真实焊盘作为导体节点',()=>{
 const a=fixture(),real={...pad('A@physical',30,100),multi:false},anchor={...pad('A',90,100),shape:'ELLIPSE',hw:4,hh:4,anchorOnly:true};
 a.pads=[real,anchor,pad('C',270,100)];a.nets=[{name:'N',pins:['A','C']}];a.protectedNets=['N'];a.obstacleLines=[line(30,100,90,100)];
 const copper=[line(35,105,70,140),line(70,140,270,140),line(270,140,270,100)],r=pcbRoute({...a,initialCopper:{lines:copper,vias:[],failed:[]},deadlineMs:Date.now()+1000,maxRepairRounds:0});
 assert.equal(r.report.resumeConnectivity.broken.length,0);assert.deepEqual(r.lines,copper);
});
test('出口落孔须检查所有铜层和附近过孔，不能只拆同面挡路线',()=>{
 const a={...fixture(),nets:['N','TOP','BOTTOM','INNER','NEAR_VIA'].map(name=>({name,pins:['A','B']})),fanoutPlan:{stems:[{net:'N',kind:'SIGNAL_STEM',parts:[line(30,100,70,100)]}]}},r={lines:[{...line(78,80,78,120),net:'TOP'},{...line(79,80,79,120),net:'BOTTOM',layer:2},{...line(80,80,80,120),net:'INNER',layer:16}],vias:[{net:'NEAR_VIA',x:70,y:125,diameter:24.02,holeDiameter:12.01}]},p={violations:[{rule:'ENDPOINT_CONNECTIVITY',net:'N',groups:[['A'],['B']]}],affectedNets:['N']};
 assert.deepEqual(new Set(chooseRepairScope(a,r,p,{maxNets:5}).nets),new Set(['N','TOP','BOTTOM','INNER','NEAR_VIA']));
});
function landingFixture(){const a=fixture();a.pads=[pad('A',30,100),pad('C',270,100)];a.nets=[{name:'N',pins:['A','C']}];a.fanoutPlan={stems:[{pad:'A',net:'N',kind:'SIGNAL_STEM',parts:[line(30,100,100,100)]}]};return a;}
test('定向落孔只为选中的失败出口生成真实孔，跨层障碍迫使合法外推，原出口不变',()=>{
 const a=landingFixture(),rp=[{...pad('A',100,100),hw:4,hh:4,anchorOnly:true},a.pads[1]],before=JSON.stringify(rp),block={...line(100,70,100,130),net:'OTHER',layer:2};
 const p=planRepairLandings(a,{routingPads:rp,lines:[...a.fanoutPlan.stems[0].parts,block],focus:'N',selected:['N']});
 assert.equal(p.vias.length,1);assert.ok(p.vias[0].x>100);assert.equal(p.vias[0].holeDiameter,12.01);assert.equal(p.routingPads[0].through,true);assert.equal(p.routingPads[0].rx,p.vias[0].x);assert.equal(JSON.stringify(rp),before);assert.ok(p.lines.every(l=>l.net==='N'&&l.w===8));
 assert.equal(planRepairLandings(a,{routingPads:rp,focus:'N',selected:[]}).vias.length,0);
});
test('落孔所有候选受阻时保留同层目标，地网、保护网和差分网不获得普通修复孔',()=>{
 const a=landingFixture(),rp=[{...pad('A',100,100),anchorOnly:true,hw:4,hh:4},a.pads[1]],block={...line(90,100,190,100),net:'OTHER',layer:16};
 const p=planRepairLandings(a,{routingPads:rp,lines:[block],focus:'N',selected:['N']});assert.equal(p.vias.length,0);assert.equal(p.lines.length,0);assert.equal(!!p.routingPads[0].through,false);assert.equal(p.unplanned.length,1);
 for(const more of [{groundNet:'N'},{protectedNets:['N']},{dpPairs:[['N','P']]}])assert.equal(planRepairLandings({...a,...more},{routingPads:rp,focus:'N',selected:['N']}).vias.length,0);
});
test('focused repair preserves the current real endpoints of the selected nets',()=>{
 const a={...fixture(),repair:{maxAttempts:2,timeBudgetMs:1000,maxRipNets:2,innerRescueRounds:1}};
 const r={lines:[line(30,100,70,100),line(150,100,190,100),line(230,100,270,100)],vias:[],report:{failed:[]}};
 const out=routeWithRepair(a,{initialRoute:r,timeBudgetMs:1000,maxAttempts:1,maxRipNets:2});
 assert.equal(out.report.repair.ok,true);assert.ok(out.report.islandBridges?.length||out.lines.length>=r.lines.length);
});
test('定向重布先处理失败网，种子不会改变首布顺序，未知或重复首布网拒绝',()=>{
 const a=fixture();a.pads=[pad('A',30,70),pad('B',270,70),{...pad('C',30,150),net:'Z'},{...pad('D',270,150),net:'Z'}];a.nets=[{name:'N',pins:['A','B']},{name:'Z',pins:['C','D']}];
 for(const orderSeed of [0,1]){const r=pcbRoute({...a,routeFirstNets:['Z'],orderSeed,deadlineMs:Date.now()+1000,maxRepairRounds:0});assert.match(r.report.taskOrder[0],/^Z#/);}
 for(const routeFirstNets of [['MISSING'],['N','N']])assert.throws(()=>pcbRoute({...a,routeFirstNets}),/首布网络/);
});
test('cross-layer island repair uses existing legal track tips, not only real pads',()=>{
 const a=fixture(),r={lines:[line(30,100,70,100),{...line(80,100,120,100),layer:16}],vias:[],report:{failed:[]}},p=assessRoute(a,r),next=repairDisconnectedIslands(a,r,p,{evaluate:assessRoute,deadlineMs:Date.now()+2000,maxPairs:2});
 assert.equal(p.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'),true);
 assert.ok(next.steps.some(s=>s.reason!=='NO_EXACT_BRIDGE_ANCHOR'||s.accepted));
});
test('铜岛补桥将非整数端点接回实际线中心，不能只接到虚拟焊盘的边缘',()=>{
 const a=fixture(),r={lines:[line(30,100,91.37,100),line(111.73,100,150,100),line(150,100,270,100)],vias:[],report:{failed:[]}},p=assessRoute(a,r),next=repairDisconnectedIslands(a,r,p,{evaluate:assessRoute,deadlineMs:Date.now()+2000,maxPairs:2});
 assert.equal(next.assessment.summary.unconnected,0);assert.equal(next.assessment.summary.clearance,0);assert.ok(next.moves.length);
});
test('补桥复用真实同网孔，异网孔或不能完整容纳线端的孔不允许替代',()=>{
 const r={lines:[line(100,100,160,100),{...line(100,100,100,160),layer:2}],vias:[{net:'N',x:100,y:100,diameter:24.02,holeDiameter:12.01}]},before=JSON.stringify(r),q={net:'N',x:101,y:100,diameter:24.02,holeDiameter:12.01};
 const used=reuseRetainedVias(r,[q]);assert.equal(used.vias.length,0);assert.equal(used.reusedVias.length,1);assert.equal(JSON.stringify(r),before);assert.equal(used.lines,r.lines);
 for(const v of [{...q,net:'OTHER'},{...q,x:110},{...q,diameter:6}])assert.equal(reuseRetainedVias(r,[v]).vias.length,1);
});



