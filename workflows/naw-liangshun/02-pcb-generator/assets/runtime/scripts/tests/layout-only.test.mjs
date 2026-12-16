import test from 'node:test';import assert from 'node:assert/strict';
import {parseJlcNetlist} from '../../workflow/lib/jlc-netlist.mjs';
import {planLayout,verifyLayout} from '../../workflow/lib/layout-only.mjs';
import {rectangularPad,linearPadPolygon} from '../pcb-native-geometry.mjs';
import {checkCold} from '../../../../scripts/run-eda.mjs';
const record=(ref,pins,name='part')=>({props:{Designator:ref,Name:name,DeviceName:ref==='J3'?'固定孔':name,Footprint:'fp',FootprintName:'original','Convert to PCB':'yes'},pinInfoMap:Object.fromEntries(pins.map((net,i)=>[String(i+1),{number:String(i+1),net}]))});
test('enet保留非数字位号、机械孔及NC，不把空网络并成同一个网',()=>{
  const r=parseJlcNetlist({version:'2.0.0',components:{a:record('USB',['A','']),b:record('WK_UP',['A']),c:record('J3',[''],'')}});
  assert.deepEqual(r.components.map(c=>c.ref),['USB','WK_UP','J3']);assert.equal(r.components[2].part,'固定孔');
  assert.deepEqual(r.nets,[{name:'A',pins:['USB.1','WK_UP.1']}]);
});
test('enet拒绝未知版本及重复位号/引脚',()=>{
  assert.throws(()=>parseJlcNetlist({version:'1',components:{}}),/2.0.0/);
  assert.throws(()=>parseJlcNetlist({version:'2.0.0',components:{a:record('RET',['A']),b:record('RET',['B'])}}),/重复/);
});
test('仅精确矩形多边形焊盘可解码；拒绝三角形/自交形状的包围盒替代',()=>{
  assert.deepEqual(rectangularPad([-5,10,'L',5,10,5,-10,-5,-10,-5,10]),{x:0,y:0,width:10,height:20});
  assert.throws(()=>rectangularPad([0,0,'L',10,0,0,10,0,0]),/不是精确矩形/);
  assert.throws(()=>rectangularPad([0,0,'L',10,10,10,0,0,10,0,0]),/不是精确矩形/);
});
test('布局保留多边形真实顶点，拒绝未知曲线和零面积载荷',()=>{
  const path=[0,0,'L',10,0,7,8,0,5,0,0];assert.deepEqual(linearPadPolygon(path),[[0,0],[10,0],[7,8],[0,5]]);
  assert.throws(()=>linearPadPolygon([0,0,'ARC',90,10,10]),/曲线/);
  assert.throws(()=>linearPadPolygon([0,0,'L',1,1,2,2]),/面积/);
});
function fixture(){const components=['P1','P2','U1','C1'].map(ref=>({ref,part:'part',x:ref==='C1'?10:0,y:0}));
  const pcb={outline:[0,0,'L',600,0,600,600,0,600,0,0],layers:4,positions:{P1:[50,50],P2:[550,50]},lockedRefs:['P1','P2'],connectors:[],componentGapMil:20};
  const circuit={components,nets:[{name:'A',pins:['U1.1','C1.1']}],pcb};
  const pads=components.map(c=>({ref:c.ref,k:c.ref+':1',num:'1',x:0,y:0,hw:10,hh:10,ang:0,layer:1,shape:'RECT'}));
  const data={pads,lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:components.map(c=>({type:'COMPONENT',body:{x:0,y:0,angle:0,attrs:{Designator:c.ref}}}))}]};return {circuit,data};}
test('布局规划保持机械锚点，只生成器件位置且不改变源几何',()=>{const {circuit,data}=fixture(),before=JSON.stringify(data),p=planLayout(data,circuit);
  assert.deepEqual([p.positions.P1.x,p.positions.P1.y],[50,50]);assert.deepEqual([p.positions.P2.x,p.positions.P2.y],[550,50]);assert.equal(JSON.stringify(data),before);
  for(const r of data.docs[0].recs){const pos=p.positions[r.body.attrs.Designator];r.body.x=pos.x;r.body.y=pos.y;const pad=data.pads.find(p=>p.ref===r.body.attrs.Designator);pad.x=pos.x;pad.y=pos.y;}
  assert.equal(verifyLayout(data,circuit).ok,true);data.lines.push({net:'A'});assert.equal(verifyLayout(data,circuit).ok,false);
});
test('布局放不下必须失败，不能覆盖固定位置或输出相撞器件',()=>{const {circuit,data}=fixture();circuit.pcb.positions.P2=[50,50];assert.throws(()=>planLayout(data,circuit),/相撞/);});
test('简单凹板框按实际材料布局，不能偷用外接矩形验收',()=>{const {circuit,data}=fixture();circuit.pcb.outline=[0,0,'L',600,0,600,300,300,300,300,600,0,600,0,0];const planned=planLayout(data,circuit);assert.equal(planned.audit.ok,true);assert.deepEqual(planned.audit.outside,[]);});
test('顶底面贴片器件可重叠投影，穿孔器件必须同时避让两面',()=>{
  const {circuit,data}=fixture();circuit.components=circuit.components.slice(0,2);data.docs[0].recs=data.docs[0].recs.slice(0,2);data.pads=data.pads.slice(0,2);
  circuit.pcb.lockedRefs=[]; // This case isolates face occupancy, not mechanical anchors.
  data.docs[0].recs.forEach((r,i)=>{r.body.x=200;r.body.y=200;r.body.layerId=i+1;data.pads[i].x=200;data.pads[i].y=200;data.pads[i].layer=i+1;});
  let result=verifyLayout(data,circuit);assert.equal(result.ok,true);assert.equal(result.bottomComponents,1);
  data.pads[0].through=true;result=verifyLayout(data,circuit);assert.equal(result.ok,false);assert.deepEqual(result.overlaps,[['P1','P2']]);
});
test('布局冷开记录未连线DRC，不能把相同结果当成布线验收通过',()=>{
  const net='[\nDESIGNATOR\nR1\nFOOTPRINT\nR\n]\n[\nDESIGNATOR\nR2\nFOOTPRINT\nR\n]\n(\nA\nR1-1 R\nR2-1 R\n)';
  const circuit={components:[{ref:'R1'},{ref:'R2'}],expectGroups:[{name:'A',pins:['R1.1','R2.1']}],pcb:{layers:4,layoutOnly:true}};
  const v={ok:true,project:{friendly:'t',pageCount:1},pcb:{comps:2,copperLayers:4,drcPassed:false,drcCount:1,drcEntries:1,drcViolations:[JSON.stringify({name:'Connection Error',list:[{errorType:'Connection Error'}]})]},schDrc:{passed:false,count:1,violations:[JSON.stringify({type:'error',rule:'SOURCE_FINDING'})]},netlist:net,pcbNetlist:net};
  const result=checkCold(v,circuit,'t');assert.equal(result.routingStatus,'NOT_ROUTED');assert.equal(result.pcbDrcErrors,1);assert.equal(result.warnings[0].type,'error');
  v.pcb.drcViolations=[JSON.stringify({name:'Clearance Error',list:[{errorType:'Clearance Error'}]})];assert.throws(()=>checkCold(v,circuit,'t'),/非未连线/);
  circuit.pcb.layoutOnly=false;assert.throws(()=>checkCold(v,circuit,'t'),/DRC/);
});
