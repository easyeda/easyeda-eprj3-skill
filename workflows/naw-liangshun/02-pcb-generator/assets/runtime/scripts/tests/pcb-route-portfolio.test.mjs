import test from 'node:test';import assert from 'node:assert/strict';
import {combineRoutePortfolio} from '../pcb-route-portfolio.mjs';import {assessRoute} from '../pcb-route-repair.mjs';
function fixture(cross=false){
 const p=(k,net,x,y,layer=1)=>({k,ref:k,num:'1',net,x,y,rx:x,ry:y,layer,through:layer===12,shape:'RECT',ang:0,hw:12,hh:12,multi:true});
 const pads=[p('A:1','ROW',30,100),p('B:1','ROW',230,100),p('C:1','COL',130,30,cross?1:12),p('D:1','COL',130,170,cross?1:12)];
 const args={pads,nets:['ROW','COL'].map(name=>({name,pins:pads.filter(p=>p.net===name).map(p=>p.k)})),netWidths:{ROW:8,COL:8},outlineSegs:[],copperLayers:2,groundNet:'RETURN',groundLayer:15,bounds:{minX:0,maxX:260,minY:0,maxY:200}};
 const row={net:'ROW',layer:1,w:8,x1:30,y1:100,x2:230,y2:100},col={net:'COL',layer:cross?1:2,w:8,x1:130,y1:30,x2:130,y2:170};
 return {args,candidates:[{id:'first',route:{lines:[row],vias:[],report:{failed:[{net:'COL'}]}}},{id:'second',route:{lines:[col],vias:[],report:{failed:[{net:'ROW'}]}}}]};
}
test('互补候选按整网组合后独立验证，原始候选和失败记录不改写',()=>{
 const {args,candidates}=fixture(),before=JSON.stringify(candidates),r=combineRoutePortfolio(args,candidates,{evaluate:assessRoute});
 assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.reason,'OFFLINE_PASSED');assert.equal(r.assessment.ok,true);assert.equal(r.route.lines.length,2);
 assert.deepEqual(r.route.report.portfolio.selection.map(s=>s.source).sort(),[0,1]);assert.equal(JSON.stringify(candidates),before);
});
test('交叉冲突或缺失可用网络不能按各网单独成功宣称整板通过',()=>{
 const {args,candidates}=fixture(true),r=combineRoutePortfolio(args,candidates,{evaluate:assessRoute});
 assert.equal(r.ok,false);assert.equal(r.reason,'NO_COMPATIBLE_SELECTION');
 const missing=combineRoutePortfolio(args,[candidates[0]],{evaluate:assessRoute});assert.equal(missing.reason,'MISSING_NET_OPTIONS');assert.deepEqual(missing.missing,['COL']);
});
test('选择有截止和节点上限，保留固定地孔且不生成普通地线',()=>{
 const {args,candidates}=fixture(),v={net:'RETURN',x:230,y:170,diameter:24.02,holeDiameter:12.01};for(const c of candidates)c.route.vias.push(v);
 const expired=combineRoutePortfolio(args,candidates,{evaluate:assessRoute,deadlineMs:Date.now()-1});assert.equal(expired.reason,'TIME_BUDGET');
 const limited=combineRoutePortfolio(args,candidates,{evaluate:assessRoute,maxNodes:1});assert.equal(limited.reason,'TIME_BUDGET');
 const r=combineRoutePortfolio(args,candidates,{evaluate:assessRoute});assert.equal(r.ok,true);assert.deepEqual(r.route.vias,[v]);assert.equal(r.route.lines.some(l=>l.net==='RETURN'),false);
});
