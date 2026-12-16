import test from 'node:test';
import assert from 'node:assert/strict';
import {signalFanoutOptions,planOutwardFanout,verifyFanoutLines,fanoutSignature,routingEndpointPads} from '../pcb-outward-fanout.mjs';
import {planSignalEscapes} from '../pcb-signal-escape.mjs';
import {planPowerEscapes} from '../pcb-power-escape.mjs';
import {planPlacementEscapes} from '../pcb-placement-escapes.mjs';
import {projectPlan} from '../../workflow/lib/project-plan.mjs';
import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';
import {routeWithRepair,assessRoute} from '../pcb-route-repair.mjs';
const config={mode:'outward',minExtensionMil:16,maxExtensionMil:120,stepMil:40,coreRefs:['芯片A']};
function fixture(){
 const pads=[];
 for(let side=0;side<4;side++)for(let i=0;i<4;i++){
  const num=side*4+i+1,x=side<2?(side?600:400):470+i*20,y=side<2?470+i*20:(side===2?400:600),net=num===1?'RETURN':'N'+num;
  pads.push({k:'芯片A:'+num,ref:'芯片A',num:String(num),net,x,y,rx:x,ry:y,hw:18,hh:4,shape:'RECT',ang:side<2?0:90,through:false,layer:1,multi:true});
 }
 const targets=pads.map((p,i)=>({...p,k:'端子'+i+':1',ref:'端子'+i,num:'1',x:1100,y:200+i*40,rx:1100,ry:200+i*40,hw:7,hh:7,layer:2}));
 const nets=pads.map((p,i)=>({name:p.net,pins:[p.k,targets[i].k]}));
 return {pads:[...pads,...targets],nets,netWidths:Object.fromEntries(nets.map(n=>[n.name,8])),bounds:{minX:0,minY:0,maxX:1400,maxY:1400},outlineSegs:[],copperLayers:4,groundNet:'RETURN',signalFanout:structuredClone(config)};
}
const planned=a=>planSignalEscapes(a,planPowerEscapes(a));
function nativeFixture(){
 const args=fixture(),refs=[...new Set(args.pads.map(p=>p.ref))],outline=[0,0,'L',1400,0,1400,1400,0,1400,0,0],circuit={components:refs.map(ref=>({ref,part:'fixture'})),nets:args.nets.map(n=>({name:n.name,pins:n.pins.map(k=>k.replace(':','.'))})),pcb:{layers:4,outline,connectors:[],groundNets:['RETURN'],signalWidthMil:8,signalFanout:args.signalFanout}};
 const data={pads:args.pads,lines:[],vias:[],outline,docs:[{docType:'PCB',recs:refs.map(ref=>({type:'COMPONENT',body:{attrs:{Designator:ref},x:500,y:500,angle:0,layerId:1}}))}]};return {args,circuit,data};
}
test('向外策略须显式启用，非法配置、错器件和无理由例外在计划阶段拒绝',()=>{
 assert.deepEqual(signalFanoutOptions(),{enabled:false});assert.deepEqual(signalFanoutOptions(false),{enabled:false});
 for(const c of [true,{}, {...config,mode:'legacy'}, {...config,minExtensionMil:0},{...config,maxExtensionMil:1},{...config,stepMil:.001},{...config,surprise:1},{...config,exceptions:[{pad:'芯片A.2',reason:''}]}])assert.throws(()=>signalFanoutOptions(c));
 assert.throws(()=>signalFanoutOptions(config,{refs:['OTHER']}));
 assert.throws(()=>signalFanoutOptions({...config,exceptions:[{pad:'芯片A.2',reason:'local'}]},{pins:['芯片A:3']}));
 const {circuit}=nativeFixture();circuit.pcb.signalFanout.coreRefs=['missing'];assert.ok(projectPlan(circuit).errors.some(x=>x.includes('signalFanout')));
});
test('同层直出保留真实盘心和目标宽度，GND仅预留，出口不预置过孔',()=>{
 const a=fixture(),before=JSON.stringify(a),s=planned(a);assert.equal(JSON.stringify(a),before);assert.deepEqual(s.fanout.unplanned,[]);
 assert.equal(s.fanout.stems.length,16);assert.equal(s.lines.length,15);assert.equal(s.reservations.length,1);assert.equal(s.vias.length,0);
 for(const e of s.fanout.stems){const p=a.pads.find(p=>p.k===e.pad),l=e.parts[0];assert.equal(e.parts.length,1);assert.equal(l.x1,p.x);assert.equal(l.y1,p.y);assert.equal(l.w,8);assert.equal(l.layer,p.layer);assert.equal(e.extensionMil,120);}
 assert.equal(s.lines.some(l=>l.net==='RETURN'),false);assert.equal(verifyFanoutLines(s.fanout,s.lines).ok,true);
 assert.ok(s.routingPads.filter(p=>p.anchorOnly).every(p=>!p.through));
});
test('outward stems never hide real destination pads from the router',()=>{
 const a=fixture(),p=planPowerEscapes(a),s=planSignalEscapes(a,p),ends=routingEndpointPads(a,{routingPads:s.routingPads});
 const real=new Set(a.pads.map(x=>x.k));assert.ok([...real].every(k=>ends.some(x=>x.k===k)));
 assert.equal(ends.find(x=>x.k==='芯片A:1').x,a.pads.find(x=>x.k==='芯片A:1').x);
 assert.ok(s.routingPads.some(x=>x.k==='芯片A:2'&&x.anchorOnly));assert.equal(s.routingPads.some(x=>x.k==='芯片A:1'&&x.anchorOnly),false);
});
test('旋转、底层及真实多边形方向均按焊盘长轴向外，不能按位号写死',()=>{
 for(const degrees of [0,45,90,135,180,270])for(const bottom of [false,true]){
  const a=fixture(),angle=degrees*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
  for(const p of a.pads){if(p.ref!=='芯片A')continue;const x=p.x-500,y=p.y-500;p.x=p.rx=500+x*c-y*s;p.y=p.ry=500+x*s+y*c;p.ang+=degrees;if(bottom)p.layer=2;
   const q=p.ang*Math.PI/180;p.shape='POLYGON';p.polygonPoints=[[-18,-4],[18,-4],[18,4],[-18,4]].map(([u,v])=>[p.x+u*Math.cos(q)-v*Math.sin(q),p.y+u*Math.sin(q)+v*Math.cos(q)]);
  }
  if(bottom)for(const p of a.pads.filter(p=>p.ref!=='芯片A'))p.layer=1;
  const r=planned(a);assert.deepEqual(r.fanout.unplanned,[],String(degrees)+'/'+bottom);
  for(const e of r.fanout.stems){const p=a.pads.find(p=>p.k===e.pad);assert.ok((e.exit[0]-p.x)*(p.x-500)+(e.exit[1]-p.y)*(p.y-500)>0);}
 }
});
test('优先长出口，真实同面障碍使其缩短；另一面贴片不阻挡同层出口',()=>{
 for(const layer of [1,2]){const a=fixture();a.pads.push({k:'BLOCK:1',ref:'BLOCK',num:'1',net:'OTHER',x:300,y:500,hw:4,hh:80,shape:'RECT',ang:0,layer,through:false});
  const r=planned(a),left=r.fanout.stems.filter(e=>Number(e.pad.split(':')[1])<=4);assert.equal(left.length,4);assert.ok(left.every(e=>e.extensionMil===(layer===1?40:120)));
 }
});
test('所有向外距离受阻时显式失败，不改向内、不缩线；正式修复器停止',()=>{
 const a=fixture();a.pads.push({k:'BLOCK:1',ref:'BLOCK',num:'1',net:'OTHER',x:360,y:500,hw:10,hh:80,shape:'RECT',ang:0,layer:1,through:true});
 const r=planned(a);assert.ok(r.fanout.unplanned.some(e=>e.reason==='NO_CLEAR_OUTWARD_STEM'));assert.ok(r.lines.every(l=>l.w===8));
 assert.throws(()=>routeWithRepair(a,{timeBudgetMs:1}),/向外扇出不可实现/);
});
test('方盘和非45度法线拒绝冒充已支持，少引脚芯片也明确报告',()=>{
 const a=fixture();a.pads[1].hw=a.pads[1].hh=4;assert.ok(planned(a).fanout.unplanned.some(e=>e.reason==='NO_UNAMBIGUOUS_PAD_NORMAL'));
 const b=fixture();b.pads[1].ang=30;assert.ok(planned(b).fanout.unplanned.some(e=>e.reason==='NON_OCTILINEAR_PAD_NORMAL'));
 const c=fixture();c.pads=c.pads.filter(p=>p.ref!=='芯片A'||Number(p.num)<16);assert.ok(planned(c).fanout.unplanned.some(e=>e.reason==='CORE_REQUIRES_16_DISTINCT_SMD_PINS'));
});
test('an explicit local exception is not rejected by a stale stem verification entry',()=>{
 const r=planned(fixture()),stem=r.fanout.stems.find(e=>e.kind==='SIGNAL_STEM'),plan={...r.fanout,exceptions:[{pad:stem.pad,reason:'local module'}],stems:[stem],unplanned:[]};
 assert.equal(verifyFanoutLines(plan,[]).ok,true);
});
test('显式局部模块例外保留原焊盘，不偷偷恢复旧的近孔扇出',()=>{
 const a=fixture();a.signalFanout.exceptions=[{pad:'芯片A.2',reason:'局部晶振模块，保留原引脚连接'}];const r=planned(a);
 assert.equal(r.fanout.stems.some(e=>e.pad==='芯片A:2'),false);assert.equal(r.escapes.some(e=>e.pad==='芯片A:2'),false);assert.ok(r.routingPads.some(p=>p.k==='芯片A:2'&&!p.anchorOnly));
 assert.equal(r.fanout.exceptions[0].pad,'芯片A:2');
});
test('出口验证允许原生拆分和共线合并，1mil缺桥、异网、异层及不足线宽仍失败',()=>{
 const r=planned(fixture()),e=r.fanout.stems.find(e=>e.kind==='SIGNAL_STEM'),l=e.parts[0],plan={enabled:true,stems:[e],unplanned:[],signature:'fixture'},mx=(l.x1+l.x2)/2,my=(l.y1+l.y2)/2;
 const pieces=[{...l,x2:mx,y2:my},{...l,x1:mx,y1:my}];assert.equal(verifyFanoutLines(plan,pieces).ok,true);assert.equal(verifyFanoutLines(plan,[l]).ok,true);
 for(const wrong of [{net:'OTHER'},{layer:2},{w:6}])assert.equal(verifyFanoutLines(plan,[{...l,...wrong}]).ok,false);
 const size=Math.hypot(l.x2-l.x1,l.y2-l.y1),dx=(l.x2-l.x1)/size,dy=(l.y2-l.y1)/size;pieces[1]={...pieces[1],x1:mx+dx,y1:my+dy};assert.equal(verifyFanoutLines(plan,pieces).ok,false);
});
test('布局和布线共用出口签名；签名不一致时停止，不能换一套计划',()=>{
 const {args,circuit,data}=nativeFixture(),p=planPlacementEscapes(data,circuit),s=planned(args);assert.equal(p.ok,true);assert.equal(p.report.outwardFanout.signature,s.fanout.signature);
 assert.equal(s.fanout.signature,fanoutSignature(s.fanout));assert.throws(()=>routeWithRepair({...args,fanoutPlan:{signature:'wrong'}},{timeBudgetMs:1}),/计划不一致/);
});
test('实际约束验收区分布局可行与保存铜箔，遗漏向外线段不会通过',()=>{
 const {circuit,data}=nativeFixture();circuit.pcb.layoutOnly=true;
 const a=verifyProjectConstraints(data,circuit);assert.equal(a.checks.find(c=>c.rule==='OUTWARD_FANOUT_READINESS').status,'PASS');
 circuit.pcb.layoutOnly=false;const b=verifyProjectConstraints(data,circuit);assert.equal(b.checks.find(c=>c.rule==='OUTWARD_FANOUT').status,'FAIL');
 data.lines=planPlacementEscapes(data,circuit).report.outwardFanout.stems.filter(e=>e.kind==='SIGNAL_STEM').flatMap(e=>e.parts);
 assert.equal(verifyProjectConstraints(data,circuit).checks.find(c=>c.rule==='OUTWARD_FANOUT').status,'PASS');
});
test('候选独立终验缺计划或缺铜均报告，不能只凭路由器自称成功',()=>{
 const args=fixture(),s=planned(args);assert.ok(assessRoute(args,{lines:s.lines,vias:[],report:{failed:[]}}).violations.some(v=>v.rule==='UNVERIFIED_GEOMETRY'));
 const proof=assessRoute({...args,fanoutPlan:s.fanout},{lines:[],vias:[],report:{failed:[]}});assert.ok(proof.violations.some(v=>v.rule==='OUTWARD_FANOUT'));
});
test('旋转45度的电源颈部沿焊盘轴线选择内外落点，保护相邻向外信号和地通道',()=>{
 const a=fixture();a.netWidths.N2=20;a.neckExceptions={N2:[{pad:'芯片A.2',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,reason:'fixture approved neck'}]};
 for(const p of a.pads.filter(p=>p.ref==='芯片A')){p.hw=35;p.hh=6.25;const x=p.x-500,y=p.y-500;p.x=p.rx=500+(x-y)*Math.SQRT1_2;p.y=p.ry=500+(x+y)*Math.SQRT1_2;p.ang+=45;}
 const p=planPowerEscapes(a);assert.equal(p.escapes.length,1);assert.ok(p.escapes[0].lengthMil<=80);assert.ok(p.lines.every(l=>l.w===8));
 const original=a.pads.find(p=>p.k==='芯片A:2'),exit=p.escapes[0].exit,dx=exit[0]-original.x,dy=exit[1]-original.y;
 assert.ok(Math.abs(dx*Math.sin(original.ang*Math.PI/180)-dy*Math.cos(original.ang*Math.PI/180))<1);
 assert.deepEqual(planned(a).fanout.unplanned,[]);
});

