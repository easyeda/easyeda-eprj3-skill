import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRoute} from '../pcb-route-repair.mjs';
import {repairViaJunctions} from '../pcb-via-junction.mjs';
function fixture(){
  const pad=(k,x,y,layer)=>({k,ref:k.split(':')[0],num:'1',net:'PWR',x,y,hw:16,hh:16,shape:'RECT',ang:0,layer,multi:true});
  const args={pads:[pad('A:1',77.019,-20,2),pad('B:1',180,100,16)],nets:[{name:'PWR',pins:['A:1','B:1']}],
    netWidths:{PWR:20},copperLayers:4,groundLayer:15,outlineSegs:[],bounds:{minX:-100,minY:-100,maxX:300,maxY:300}};
  const route={lines:[
    {net:'PWR',layer:2,w:20,x1:77.019,y1:-20,x2:77.019,y2:97.019},
    {net:'PWR',layer:2,w:20,x1:77.019,y1:97.019,x2:80,y2:100},
    {net:'PWR',layer:16,w:20,x1:80,y1:100,x2:180,y2:100},
    {net:'OTHER',layer:2,w:8,x1:95.763,y1:20,x2:95.763,y2:84.564}],
    vias:[{net:'PWR',x:80,y:100,diameter:24.02,holeDiameter:12.01}]};
  return {args,route};
}
test('非固定过孔及相连折线局部移位后，完整网络/线宽/净空/真实泪滴均通过',()=>{
  const {args,route}=fixture(),original=structuredClone(route),before=assessRoute(args,route);
  assert.deepEqual(before.summary,{unconnected:0,clearance:0,width:0,teardropMissing:1});
  const result=repairViaJunctions(args,route,before,{evaluate:assessRoute});
  assert.equal(result.moves.length,1);
  assert.equal(result.assessment.ok,true);
  assert.equal(assessRoute(args,result.route).ok,true);
  assert.deepEqual(route,original,'候选搜索不能原地改写输入');
  assert.deepEqual(result.route.lines.find(l=>l.net==='OTHER'),original.lines[3]);
  assert.equal(result.route.vias[0].diameter,original.vias[0].diameter);
  assert.equal(result.route.vias[0].holeDiameter,original.vias[0].holeDiameter);
  assert.ok(Math.hypot(result.route.vias[0].x-80,result.route.vias[0].y-100)<=8);
});
test('固定出口孔、受保护网和耗尽预算均不移动过孔，保留失败证据',()=>{
  const {args,route}=fixture(),before=assessRoute(args,route);
  for(const options of [{fixedVias:route.vias},{deadlineMs:Date.now()-1}]){
    const result=repairViaJunctions(args,route,before,{evaluate:assessRoute,...options});
    assert.deepEqual(result.moves,[]);assert.equal(result.assessment.ok,false);assert.deepEqual(result.route,route);
  }
  const result=repairViaJunctions({...args,protectedNets:['PWR']},route,before,{evaluate:assessRoute});
  assert.deepEqual(result.moves,[]);assert.equal(result.assessment.ok,false);
});
