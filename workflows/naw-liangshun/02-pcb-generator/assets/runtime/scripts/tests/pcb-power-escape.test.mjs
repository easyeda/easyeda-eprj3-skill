import test from 'node:test';
import assert from 'node:assert/strict';
import {planPowerEscapes} from '../pcb-power-escape.mjs';
import {routeWithRepair,assessRoute} from '../pcb-route-repair.mjs';
import {verifyPowerTargetWidth} from '../pcb-required-quality.mjs';
import {Board} from '../p2-pcbmaze.mjs';
import {copperChangeFits,copperViaFits} from '../p2-pcbmaze.mjs';
import {brokenSignalNets} from '../pcb-connectivity.mjs';
const p=(k,net,x,y,hw,hh)=>({k,id:k,ref:k.split(':')[0],num:k.split(':')[1],net,x,y,rx:x,ry:y,hw,hh,shape:'RECT',ang:0,layer:1,multi:net==='SUPPLY'});
function fixture(gridMil=1){
  const pads=[p('Q1:1','SUPPLY',100,100,35,6.25),p('Q1:2','AUX',100,120,35,6.25),p('Q1:3','AUX',100,80,35,6.25),p('J1:1','SUPPLY',290,100,18,18)];
  return {pads,nets:[{name:'SUPPLY',pins:['Q1:1','J1:1']},{name:'AUX',pins:[]}],netWidths:{SUPPLY:20,AUX:8},
    neckExceptions:{SUPPLY:[{pad:'Q1.1',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,reason:'测试：限定封装出口'}]},
    bounds:{minX:0,minY:0,maxX:360,maxY:200},outlineSegs:[],copperLayers:2,groundNet:'RETURN',groundLayer:15,gridMil,octilinear:true};
}
test('1/2mil搜索网格均按限定电源短出口8mil连接20mil主干，原始几何保持不变',()=>{
  for(const gridMil of [1,2]){const a=fixture(gridMil),before=JSON.stringify(a),plan=planPowerEscapes(a);
    assert.equal(plan.escapes.length,1);assert.equal(plan.lines[0].w,8);
    const landing=plan.routingPads.find(p=>p.k==='Q1:1');assert.equal(landing.x%gridMil,0);assert.equal(landing.y%gridMil,0);assert.ok(plan.escapes[0].lengthMil<=80);
    const r=routeWithRepair(a);assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.acceptance));
    assert.equal(r.lines.filter(l=>l.w===8).length,1);assert.ok(r.lines.some(l=>l.w===20));
    assert.equal(verifyPowerTargetWidth({...a,...r},{name:'SUPPLY',widthMil:20,neckExceptions:a.neckExceptions.SUPPLY}).status,'PASS');
    assert.equal(JSON.stringify(a),before);
  }
});
test('收颈超长/离开限定焊盘/超累计预算/低于最小宽度均失败，不能豁免整网',()=>{
  const a=fixture(),r=routeWithRepair(a);assert.equal(r.report.repair.ok,true);
  for(const mutate of [s=>{s.lines.find(l=>l.w===8).x2=190;},s=>{s.lines.find(l=>l.w===8).w=7;},s=>s.lines.push({...s.lines.find(l=>l.w===8)})]){
    const bad=structuredClone(r);mutate(bad);assert.ok(assessRoute(a,bad).violations.some(v=>v.rule==='TARGET_WIDTH'));
  }
  assert.throws(()=>planPowerEscapes({...a,neckExceptions:{SUPPLY:[{...a.neckExceptions.SUPPLY[0],maxLengthMil:30}]}}),/预算不足/);
});
test('较粗网格只减少搜索节点，坐标转换与物理净空阈值保持mil单位',()=>{
  const fine=new Board(0,0,360,200,[],20,1),coarse=new Board(0,0,360,200,[],20,2);
  assert.ok(coarse.N<fine.N*.26);assert.equal(coarse.wx(coarse.gx(100)),100);assert.equal(coarse.wy(coarse.gy(80)),80);
  assert.equal(fine.edgeMin,coarse.edgeMin);assert.throws(()=>new Board(0,0,10,10,[],20,4),/网格/);
});

test('相邻异网宽线落点按实际净空错开，重复出口声明拒绝',()=>{
  const a=fixture();a.pads.find(p=>p.k==='Q1:2').net='SECOND';a.netWidths.SECOND=20;
  a.neckExceptions.SECOND=[{...a.neckExceptions.SUPPLY[0],pad:'Q1.2'}];
  a.pads.push(p('Q1:4','AUX',100,140,35,6.25));
  const plan=planPowerEscapes(a),exits=plan.escapes;
  assert.equal(exits.length,2);assert.notDeepEqual(exits[0].exit,exits[1].exit);
  for(const v of plan.vias)assert.ok(copperViaFits(v,{...a,lines:plan.lines,vias:plan.vias.filter(q=>q!==v)}));
  const landing=plan.routingPads.find(p=>p.k==='Q1:1'),b=plan.routingPads.find(p=>p.k==='Q1:2');
  assert.ok(copperChangeFits([{net:b.net,layer:1,x1:b.x,y1:b.y,x2:b.x+4,y2:b.y,w:20}],plan.lines,{...a,pads:[...a.pads,landing],vias:[]}));
  assert.throws(()=>planPowerEscapes({...a,neckExceptions:{SUPPLY:[...a.neckExceptions.SUPPLY,...a.neckExceptions.SUPPLY]}}),/重复/);
});

test('bounded dogleg clears a blocked straight power exit without changing trunk width or source geometry',()=>{
  const a={...fixture(),pads:[p('DRIVE:1','SUPPLY',100,100,34,7),p('DRIVE:2','AUX',100,126,34,7),
    p('DRIVE:3','AUX',100,74,34,7),p('BLOCK:1','AUX',232,75,34,24),p('LEFT:1','AUX',20,100,10,100),
    p('OUT:1','SUPPLY',400,160,18,18)],
    netWidths:{SUPPLY:100,AUX:8},nets:[{name:'SUPPLY',pins:['DRIVE:1','OUT:1']},{name:'AUX',pins:[]}],
    neckExceptions:{SUPPLY:[{pad:'DRIVE.1',layer:1,minWidthMil:13,maxDistanceMil:150,maxLengthMil:150,reason:'Bounded source exit'}]},
    bounds:{minX:0,minY:0,maxX:500,maxY:300}};
  const before=JSON.stringify(a),plan=planPowerEscapes(a),escape=plan.escapes[0];
  assert.equal(escape.targetMil,100);assert.equal(escape.widthMil,13);
  assert.ok(escape.lengthMil<=150);assert.ok(plan.lines.length>=2);
  assert.ok(plan.lines.some(l=>Math.abs(l.x2-l.x1)>1&&Math.abs(l.y2-l.y1)>1));
  assert.ok(copperChangeFits(plan.lines,[],{...a,vias:plan.vias}));
  assert.equal(JSON.stringify(a),before);
  const blocked=structuredClone(a);blocked.pads.push(p('WALL:1','AUX',180,160,100,100));
  assert.throws(()=>planPowerEscapes(blocked),/无合法几何/);
});

test('非整数盘心的多个短出口仍通过实际铜箔连通，虚拟落点不能充当导体',()=>{
  const a=fixture(2);a.pads.push(p('Q1:4','AUX',100,140,35,6.25),p('Q1:5','SUPPLY',100,160,35,6.25),p('Q1:6','AUX',100,180,35,6.25));
  a.bounds.maxY=260;a.nets[0].pins.push('Q1:5');a.neckExceptions.SUPPLY.push({...a.neckExceptions.SUPPLY[0],pad:'Q1.5'});
  for(const p of a.pads){p.x+=.003;p.rx=p.x;p.y+=.999;p.ry=p.y;}
  const r=routeWithRepair(a);assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.acceptance));
  assert.equal(r.report.powerEscapes.length,2);assert.deepEqual(brokenSignalNets({...a,...r},{isGround:n=>n!=='SUPPLY',copperLayers:2}),[]);
  for(const e of r.report.powerEscapes){assert.equal(e.exit[0]%2,0);assert.equal(e.exit[1]%2,0);assert.ok(e.lengthMil<=80);}
});
