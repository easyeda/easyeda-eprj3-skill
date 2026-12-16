import test from 'node:test';import assert from 'node:assert/strict';import {mapNativeDrc} from '../pcb-native-drc.mjs';
const leaf=(id,net,type,x,y)=>({net,errorObjType:type,objs:[id],explanation:{str:'Disconnected',errData:{obj1:id,net,layerIds:[1],position:{x,y}}}});
test('原生类别数和错误对象数分别统计，按实际ID映射位号而非内部后缀',()=>{
 const raw={ok:true,value:{passed:false,count:1,violations:[JSON.stringify({name:'Connection Error',count:2,list:[{name:'RETURN',list:[leaf('C-ie38','RETURN','SMD Pad',10.5,20),leaf('via-id','RETURN','Via',11,20)]}]})]}};
 const g={pads:[{id:'C-ie38',k:'CORE:107',ref:'CORE',num:'107',net:'RETURN'}],vias:[{id:'via-id',net:'RETURN',x:110,y:200}],lines:[]};
 const r=mapNativeDrc(raw,g);assert.equal(r.status,'FAILED');assert.equal(r.categoryCount,1);assert.equal(r.objectCount,2);assert.equal(r.byNet.RETURN,2);
 assert.equal(r.objects[0].mapped[0].pad,'CORE:107');assert.deepEqual(r.objects[0].position,{x:105,y:200,unit:'mil'});
});
test('空的已执行DRC可报告通过，缺记录、截断或失败标志矛盾均未验证',()=>{
 assert.equal(mapNativeDrc({ok:true,value:{passed:true,count:0,violations:[]}}).ok,true);
 for(const raw of [{},{ok:false},{value:{passed:false,count:0,violations:[]}},{value:{passed:true,count:1,violations:[]}},{value:{passed:false,count:1,violations:['bad json']}}])assert.equal(mapNativeDrc(raw).status,'NOT_VERIFIED');
 const r=mapNativeDrc({passed:false,count:1,violations:[{name:'Error',count:2,list:[leaf('x','N','Line',0,0)]}]});assert.equal(r.status,'NOT_VERIFIED');
});
