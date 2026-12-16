import test from 'node:test';
import assert from 'node:assert/strict';
import {finishCopper} from '../p2-pcbmaze.mjs';

test('收尾不得将铺铜地盘与接入孔自动补成普通导线，网名可重命名',()=>{
  for(const groundNet of ['GND','CHASSIS_RETURN']){
    const pads=[0,200].map((x,i)=>({k:'P:'+i,net:groundNet,x,y:0,rx:x,ry:0,layer:1,hw:10,hh:10,shape:'RECT',multi:true}));
    const vias=[0,200].map(x=>({net:groundNet,x:x+20,y:0,diameter:24.02,holeDiameter:12.01}));
    const input={pads,vias,lines:[],outlineSegs:[]};
    assert.ok(finishCopper(input).lines.length>0,'fixture exercises the automatic pad/via connection path');
    assert.deepEqual(finishCopper({...input,groundNet}).lines,[]);
    assert.deepEqual(finishCopper({...input,excludedNets:[groundNet]}).lines,[]);
  }
});
