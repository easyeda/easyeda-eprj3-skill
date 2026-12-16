import test from 'node:test';import assert from 'node:assert/strict';
import {distSegSeg,pcbLocalCheck,copperChangeFits} from '../p2-pcbmaze.mjs';
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
test('真实工程长短平行线的净空不能被浮点消减高估，交换/反向结果一致',()=>{
 const a=[1848.625628595189,1151.7543705603052,1848.625628595189,1351.374371404811],b=[1836.848,1170.8982564935066,1836.848,1172.8918896103896],expected=a[0]-b[0];
 for(const u of [a,[...a.slice(2),...a.slice(0,2)]])for(const v of [b,[...b.slice(2),...b.slice(0,2)]]){close(distSegSeg(...u,...v),expected);close(distSegSeg(...v,...u),expected);}
 const line=(net,q)=>({net,layer:2,w:8,x1:q[0],y1:q[1],x2:q[2],y2:q[3]}),lines=[line('A',a),line('B',b)],ctx={pads:[],vias:[],outlineSegs:[]};
 assert.equal(copperChangeFits([lines[1]],[lines[0]],ctx),false);const p=pcbLocalCheck({...ctx,lines});assert.equal(p.clrViolations,1);close(p.violations[0].d,3.778);
});
test('线段距离处理交叉、共线重叠、分离、零长和旋转/平移后的细间距平行线',()=>{
 for(const [a,b,d]of [[[0,0,10,10],[0,10,10,0],0],[[0,0,10,0],[3,0,7,0],0],[[0,0,10,0],[15,0,20,0],5],[[3,4,3,4],[0,0,0,0],5],[[5,3,5,3],[0,0,10,0],3]])close(distSegSeg(...a,...b),d);
 for(const angle of [0,Math.PI/4,Math.PI/2,Math.PI*.731]){const c=Math.cos(angle),s=Math.sin(angle),p=(x,y)=>[1e6+x*c-y*s,-2e6+x*s+y*c],a=[...p(0,0),...p(2000,0)],b=[...p(951,12.01),...p(953,12.01)];close(distSegSeg(...a,...b),12.01);}
});
