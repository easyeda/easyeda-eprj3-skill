import test from 'node:test';import assert from 'node:assert/strict';
import {routeFailureScore,routeAssessmentScore,compareRouteScores}from'../pcb-route-score.mjs';
const net=(name,count)=>({name,pins:Array.from({length:count},(_,i)=>name+':'+i)});
test('一个62脚大网断开60脚不能优于20个各缺1脚的小网',()=>{
 const nets=[net('RAIL',62),...Array.from({length:20},(_,i)=>net('S'+i,2))],many=nets.slice(1).map(n=>({net:n.name,left:[n.pins[1]]})),rail=[{net:'RAIL',left:nets[0].pins.slice(2)}];
 assert.ok(compareRouteScores(routeFailureScore(many,nets),routeFailureScore(rail,nets))<0);
});
test('实际角色映射的优先网络保留连接，不由网名或固定板型猜测',()=>{
 const nets=[net('CUSTOM_SUPPLY',3),net('GND',80),net('DATA',80)],p={priorityNets:['CUSTOM_SUPPLY']};
 assert.ok(compareRouteScores(routeFailureScore([{net:'DATA',left:Array(60).fill('x')}],nets,p),routeFailureScore([{net:'CUSTOM_SUPPLY',left:['x']}],nets,p))<0);
});
test('失败列表缺left时保守估计，重复同网报告不重复计数',()=>{
 const n=[net('A',5)],s=routeFailureScore([{net:'A'},{net:'A',left:['x']}],n);
 assert.deepEqual(s,[0,4,1]);
});
const proof=violations=>({violations});
test('净空不可交易；净空相同时连接优先于局部几何修饰，未连仍不通过',()=>{
 const a=proof([{rule:'UNCONNECTED',net:'A',groups:20}]),b=proof([{rule:'clr-line-pad',net:'B'}]);
 assert.ok(compareRouteScores(routeAssessmentScore({},a),routeAssessmentScore({},b))<0);
 const c=proof([{rule:'UNCONNECTED',net:'A',groups:2},{rule:'TARGET_WIDTH',net:'A'}]),d=proof([{rule:'UNCONNECTED',net:'A',groups:3}]);
 assert.ok(compareRouteScores(routeAssessmentScore({},c),routeAssessmentScore({},d))<0);
 assert.equal(assessOk(d),false);
});
function assessOk(p){return routeAssessmentScore({},p)[1]===0;}
test('局部组与端点组取最大缺口，不重复计数；优先网分组不能因总违规少而退步',()=>{
 const a=proof([{rule:'UNCONNECTED',net:'P',groups:2},{rule:'ENDPOINT_CONNECTIVITY',net:'P',groups:[['a'],['b']]}]),b=proof([{rule:'UNCONNECTED',net:'P',groups:53}]);
 assert.deepEqual(routeAssessmentScore({priorityNets:['P']},a),[0,1,1,1,0,2]);
 assert.ok(compareRouteScores(routeAssessmentScore({priorityNets:['P']},a),routeAssessmentScore({priorityNets:['P']},b))<0);
});
test('连通相同时仍比较其余必需项，评分不会把缺泪滴变成通过',()=>{
 const a=proof([]),b=proof([{rule:'TEARDROP_EXIT',net:'A'}]);assert.ok(compareRouteScores(routeAssessmentScore({},a),routeAssessmentScore({},b))<0);assert.equal(b.violations.length,1);
});






