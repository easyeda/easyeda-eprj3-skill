import test from 'node:test';import assert from 'node:assert/strict';
import {pcbRoute} from '../p2-pcbmaze.mjs';import {assessRoute} from '../pcb-route-repair.mjs';
function fixture(){
 const pads=[30,150].map((x,i)=>({k:'P'+i+':1',ref:'P'+i,num:'1',net:'DATA',x,y:50,hw:12,hh:12,ang:0,shape:'RECT',layer:1,multi:true}));
 const partial={lines:[{net:'DATA',layer:1,x1:30,y1:50,x2:60,y2:50,w:8}],vias:[],failed:[]};
 return {pads,nets:[{name:'DATA',pins:pads.map(p=>p.k)}],netWidths:{DATA:8},outlineSegs:[],bounds:{minX:0,minY:0,maxX:200,maxY:100},copperLayers:2,maxRepairRounds:0,initialCopper:partial};
}
test('同网已有少量铜且failed空数组时，仍从实际连通图识别待布任务并补通',()=>{
 const a=fixture(),before=JSON.stringify(a),r=pcbRoute(a);assert.equal(r.report.resumeConnectivity.broken.length,1);assert.equal(r.report.preplaced.routedNow,1);
 assert.equal(assessRoute(a,r).ok,true);assert.equal(JSON.stringify(a),before);
});
test('声明保留的网络实际上断开时明确拒绝，不能用原有走线或自报计数放行',()=>{
 assert.throws(()=>pcbRoute({...fixture(),protectedNets:['DATA']}),/并未实际连通/);
});

test('续跑连通图计入固定出口铜；不误拆受保护主干，缺少固定铜时仍拒绝',()=>{
 const a=fixture(),fixed=a.initialCopper.lines;
 a.initialCopper={lines:[{net:'DATA',layer:1,w:8,x1:60,y1:50,x2:150,y2:50}],vias:[],failed:[]};
 a.protectedNets=['DATA'];a.obstacleLines=fixed;
 const r=pcbRoute(a);assert.deepEqual(r.report.resumeConnectivity.broken,[]);assert.equal(r.report.preplaced.routedNow,0);
 assert.equal(assessRoute(a,{...r,lines:[...fixed,...r.lines]}).ok,true);
 assert.throws(()=>pcbRoute({...a,obstacleLines:[]}),/并未实际连通/);
});
