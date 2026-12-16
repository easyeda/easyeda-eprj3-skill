import test from 'node:test';
import assert from 'node:assert/strict';
import {pcbRoute,pcbLocalCheck,finishCopper} from '../p2-pcbmaze.mjs';

test('连续铜形距离捕获采样点之间的焊盘净空违规',()=>{
  const p={k:'SMALL:1',net:'OTHER',x:1/6,y:9.9885,hw:.01,hh:.01,ang:0,shape:'RECT',layer:1};
  const data={pads:[p],lines:[{net:'DATA',layer:1,x1:0,y1:0,x2:1,y2:0,w:8}],vias:[],outlineSegs:[]};
  assert.ok(pcbLocalCheck(data).violations.some(v=>v.type==='clr-line-pad'));
});
test('局部验收与收尾接受预算，过期时停止，不能返回通过',()=>{
  const data={pads:[],lines:[],vias:[],outlineSegs:[],deadlineMs:1};
  assert.throws(()=>pcbLocalCheck(data),e=>e.code==='ROUTE_TIME_BUDGET');
  assert.throws(()=>finishCopper(data),e=>e.code==='ROUTE_TIME_BUDGET');
});
test('搜索完成后预算耗尽，收尾仍返回真实铜箔检查点并标为未验证',t=>{
  let now=0;t.mock.method(Date,'now',()=>now);
  const pads=[30,150].map((x,i)=>({k:'P'+i+':1',ref:'P'+i,num:'1',net:'DATA',x,y:50,hw:12,hh:12,ang:0,shape:'RECT',layer:1,multi:true}));
  const r=pcbRoute({pads,nets:[{name:'DATA',pins:pads.map(p=>p.k)}],netWidths:{DATA:8},outlineSegs:[],bounds:{minX:0,minY:0,maxX:200,maxY:100},copperLayers:2,maxRepairRounds:0,deadlineMs:500,onCheckpoint:()=>{now=1000;}});
  assert.ok(r.lines.length>0);assert.equal(r.report.timedOut,true);assert.equal(r.report.acceptance,'NOT_VERIFIED');
});
