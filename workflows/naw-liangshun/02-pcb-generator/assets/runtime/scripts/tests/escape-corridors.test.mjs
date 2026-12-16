import test from 'node:test';
import assert from 'node:assert/strict';
import {escapeCorridorOptions,escapeCorridorPolicy} from '../../workflow/lib/escape-corridors.mjs';
import {planLayout,predictPlacementGeometry,verifyEscapeCorridors,verifyLayout} from '../../workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';
import {projectPlan} from '../../workflow/lib/project-plan.mjs';

function core(ref='CORE',rotation=0){
  const a=rotation*Math.PI/180,cs=Math.cos(a),sn=Math.sin(a),pads=[];
  for(let i=0;i<4;i++)for(const [x,y,hw,hh]of [[-60+i*40,100,5,20],[-60+i*40,-100,5,20],[100,-60+i*40,20,5],[-100,-60+i*40,20,5]]){
    const num=String(pads.length+1);pads.push({ref,k:ref+':'+num,num,x:x*cs-y*sn,y:x*sn+y*cs,hw,hh,ang:rotation,layer:1,net:'S',shape:'RECT',through:false});
  }
  return {ref,x:0,y:0,layer:1,through:false,pads,local:{x0:-120,x1:120,y0:-120,y1:120}};
}
const block=(x=-60,y=180,layer=1)=>({ref:'BLOCK',x,y,layer,through:false,pads:[],local:{x0:-10,x1:10,y0:-10,y1:10}});
const circuit=(options={lengthMil:200})=>({components:[{ref:'CORE'},{ref:'BLOCK'}],nets:[{name:'S',pins:['CORE.1','BLOCK.1']}],pcb:{escapeCorridors:options}});

test('定向走廊缺省关闭，不为通用板套用400mil或样板位号',()=>{
  assert.equal(escapeCorridorOptions({}).enabled,false);
  const c=circuit();delete c.pcb.escapeCorridors;
  assert.equal(escapeCorridorPolicy([core(),block()],c).audit().configured,false);
});

test('使用焊盘长轴外法线而非中心径向，有限宽度能识别偏离零宽射线的占地',()=>{
  const c=circuit(),a=core(),b=block(-51,180),p=escapeCorridorPolicy([a,b],c),first=p.templates.get('CORE').corridors[0];
  assert.ok(Math.abs(first.dx)<1e-10);assert.ok(first.dy>.9999);
  assert.equal(Math.round(first.y),120,'从铜边开始而非盘心');
  assert.equal(p.audit().cores[0].blockedPads,1);
  assert.equal(p.audit().status,'CONGESTION_DIAGNOSTIC');
});

test('有限长度和层面参与诊断，底层贴片不挡顶层；穿孔件仍挡两面',()=>{
  const a=core(),b=block(-60,180,2),c=circuit();
  assert.equal(escapeCorridorPolicy([a,b],c).audit().cores[0].blockedPads,0);
  b.through=true;assert.equal(escapeCorridorPolicy([a,b],c).audit().cores[0].blockedPads,1);
  b.y=350;assert.equal(escapeCorridorPolicy([a,b],c).audit().cores[0].blockedPads,0);
});

test('45度旋转的多边形焊盘从实际顶点推导朝向，忽略过期角度属性',()=>{
  const a=core('CORE',45),p=a.pads[0],angle=Math.PI/4,cs=Math.cos(angle),sn=Math.sin(angle);
  p.polygonPoints=[[-p.hw,-p.hh],[p.hw,-p.hh],[p.hw,p.hh],[-p.hw,p.hh]].map(([x,y])=>[p.x+x*cs-y*sn,p.y+x*sn+y*cs]);
  p.ang=0;p.shape='POLYGON';
  const policy=escapeCorridorPolicy([a],circuit()),q=policy.templates.get('CORE').corridors[0];
  assert.ok(Math.abs(q.dx+Math.SQRT1_2)<1e-9);assert.ok(Math.abs(q.dy-Math.SQRT1_2)<1e-9);
});

test('候选核心后放时也检查先放的大件，代价与阻挡检查对称',()=>{
  const a=core(),b=block(),p=escapeCorridorPolicy([a,b],circuit());
  const forward=p.impact(b,b.x,b.y,[{ref:a.ref,x:a.x,y:a.y,node:a}]),reverse=p.impact(a,a.x,a.y,[{ref:b.ref,x:b.x,y:b.y,node:b}]);
  assert.deepEqual(forward,reverse);assert.ok(forward.cost>0);
});

test('hard模式拒绝不能推导法线的方盘，不把BGA能力推定成已实现',()=>{
  const a=core();a.pads.forEach(p=>{p.hw=10;p.hh=10;});
  const p=escapeCorridorPolicy([a],circuit({lengthMil:200,mode:'hard'})).audit();
  assert.equal(p.ok,false);assert.equal(p.status,'NOT_VERIFIED');assert.equal(p.unsupported.length,16);
});

test('走廊选项验证拒绝非法长度/权重/未知字段与不存在的核心位号',()=>{
  for(const value of [true,[],{}, {lengthMil:-1},{lengthMil:200,widthMil:0},{lengthMil:200,weight:-1},{lengthMil:200,mode:'skip'},{lengthMil:200,extra:1},{lengthMil:200,coreRefs:['missing']}]){
    assert.throws(()=>escapeCorridorOptions({escapeCorridors:value},['CORE']),/escapeCorridors/);
  }
  assert.equal(escapeCorridorOptions({escapeCorridors:{lengthMil:200,weight:0}}).weight,0);
});

function layoutFixture(){
  const a=core(),c=circuit();a.x=400;a.y=400;a.pads=a.pads.map(p=>({...p,x:p.x+400,y:p.y+400}));
  const b=block(0,0);b.pads=[0,20].map((x,i)=>({ref:'BLOCK',k:'BLOCK:'+(i+1),num:String(i+1),x,y:0,hw:10,hh:10,shape:'RECT',ang:0,layer:1,net:'S',through:false}));
  const data={pads:[...a.pads,...b.pads],lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:[a,b].map(n=>({type:'COMPONENT',body:{x:n.x,y:n.y,angle:0,layerId:n.layer,attrs:{Designator:n.ref}}}))}]};
  c.pcb={outline:[0,0,'L',1100,0,1100,1100,0,1100,0,0],layers:4,positions:{CORE:[400,400]},lockedRefs:['CORE'],connectors:[],componentGapMil:10,placementGridMil:20};
  return {data,circuit:c};
}

test('拥塞代价参与选位且保留固定核心，关闭功能后摆位完全兼容',()=>{
  const {data,circuit:c}=layoutFixture(),before=JSON.stringify(data),old=planLayout(data,c,{reserveEscapes:false});
  c.pcb.escapeCorridors={lengthMil:220,weight:100};
  const withCost=planLayout(data,c,{reserveEscapes:false}),disabled=planLayout(data,{...c,pcb:{...c.pcb,escapeCorridors:false}},{reserveEscapes:false});
  assert.deepEqual(old.positions,disabled.positions);assert.equal(JSON.stringify(data),before);
  assert.deepEqual(withCost.positions.CORE,old.positions.CORE);
  const oldAudit=verifyEscapeCorridors(predictPlacementGeometry(data,old.positions),c);
  assert.ok(oldAudit.cores[0].blockedPads>withCost.escapeCorridors.cores[0].blockedPads);
  assert.equal(verifyLayout(predictPlacementGeometry(data,withCost.positions),c).ok,true);
});

test('hard走廊在写入后的实际几何和有铜箔的项目验收中复查',()=>{
  const {data,circuit:c}=layoutFixture();c.pcb.escapeCorridors={lengthMil:220,mode:'hard'};
  const planned=planLayout(data,c,{reserveEscapes:false}),saved=predictPlacementGeometry(data,planned.positions);
  assert.equal(verifyEscapeCorridors(saved,c).ok,true);
  const changed=predictPlacementGeometry(data,{...planned.positions,BLOCK:{...planned.positions.BLOCK,x:340,y:580}});
  assert.equal(verifyEscapeCorridors(changed,c).ok,false);
  changed.lines=[{net:'S',layer:1,w:8,x1:1,y1:1,x2:2,y2:1}];
  const check=verifyProjectConstraints(changed,c).checks.find(x=>x.rule==='ESCAPE_CORRIDORS');
  assert.equal(check.status,'FAIL');
  c.pcb.escapeCorridors.mode='prefer';
  const soft=verifyProjectConstraints(changed,c);assert.equal(soft.checks.some(x=>x.rule==='ESCAPE_CORRIDORS'),false);assert.equal(soft.diagnostics[0].status,'CONGESTION_DIAGNOSTIC');
});

test('任务规划对走廊字段报错，硬模式下已锁定的大件不被静默移动',()=>{
  const {data,circuit:c}=layoutFixture();c.pcb.escapeCorridors={lengthMil:'200'};
  assert.ok(projectPlan(c).errors.some(e=>e.includes('escapeCorridors')));
  c.pcb.escapeCorridors={lengthMil:220,mode:'hard'};c.pcb.positions.BLOCK=[340,580];c.pcb.lockedRefs.push('BLOCK');
  assert.throws(()=>planLayout(data,c,{reserveEscapes:false}),/布局锚点/);
});
