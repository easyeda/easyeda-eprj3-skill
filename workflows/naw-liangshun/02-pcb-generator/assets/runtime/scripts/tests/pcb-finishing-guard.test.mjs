import test from 'node:test';import assert from 'node:assert/strict';
import {retainCopperTopology} from '../pcb-finishing-guard.mjs';
const pad=(k,x,y)=>({k,net:'N',x,y,rx:x,ry:y,layer:1,hw:2,hh:2,shape:'RECT'});
const line=(x1,y1,x2,y2,more={})=>({net:'N',layer:1,w:8,x1,y1,x2,y2,...more});
test('后处理不得拆开已连焊盘，其他网的安全修改仍保留',()=>{
 const pads=[pad('A',0,0),pad('B',100,0)],before=[line(0,0,100,0)],after=[line(0,0,40,0),line(60,0,100,0),line(0,100,100,100,{net:'OTHER'})];
 const r=retainCopperTopology({pads,vias:[],before,after});assert.equal(r.rejected[0].reason,'PAD_CONNECTION_LOST');assert.ok(r.lines.some(l=>l.net==='OTHER'));assert.deepEqual(r.lines.filter(l=>l.net==='N'),before);
});
test('未连数量相同也不能交换岛内连接；连接两个旧岛则允许',()=>{
 const pads=[pad('A',0,0),pad('B',100,0),pad('C',0,100),pad('D',100,100)],before=[line(0,0,100,0),line(0,100,100,100)];
 const swapped=[line(0,0,0,100),line(100,0,100,100)];assert.equal(retainCopperTopology({pads,vias:[],before,after:swapped}).rejected.length,1);
 const joined=[...before,line(0,0,0,100)];assert.equal(retainCopperTopology({pads,vias:[],before,after:joined}).rejected.length,0);
});
test('已存在的强制出口必须连续覆盖；合法拆分允许；未完成出口不能靠回滚伪造完成',()=>{
 const pads=[pad('A',0,0),pad('B',100,0)],stem=line(0,0,100,0),before=[stem],bypass=[line(0,0,0,100),line(0,100,100,100),line(100,100,100,0)];
 assert.equal(retainCopperTopology({pads,vias:[],before,after:bypass,protectedLines:[stem]}).rejected[0].reason,'PROTECTED_SPAN_LOST');
 assert.equal(retainCopperTopology({pads,vias:[],before,after:[line(0,0,50,0),line(50,0,100,0)],protectedLines:[stem]}).rejected.length,0);
 assert.equal(retainCopperTopology({pads,vias:[],before:[],after:[],protectedLines:[stem]}).rejected.length,0);
});
test('删除过孔不能先改变基线再掩盖断线，拒绝时线和孔均恢复',()=>{
 const pads=[pad('A',0,0),{...pad('B',100,0),layer:2}],before=[line(0,0,50,0),line(50,0,100,0,{layer:2})],oldVia={net:'N',x:50,y:0,diameter:24.02};
 const r=retainCopperTopology({pads,before,after:before,vias:[],beforeVias:[oldVia]});
 assert.equal(r.rejected[0].reason,'PAD_CONNECTION_LOST');assert.deepEqual(r.vias,[oldVia]);assert.deepEqual(r.lines,before);
});
