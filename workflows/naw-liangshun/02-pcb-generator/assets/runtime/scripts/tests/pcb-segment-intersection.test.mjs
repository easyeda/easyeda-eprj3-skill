import test from 'node:test';import assert from 'node:assert/strict';
import {distSegSeg} from '../p2-pcbmaze.mjs';
import {orientationSign,segmentsIntersect2d} from '../pcb-segment-geometry.mjs';
test('几乎共线但范围分离的真实布线不能因浮点交点变成短路',()=>{
  const a=[120.00000000000003,630,180.419,690.419],b=[220.00000000000003,730,473.293,983.293];
  for(const flip of [1,-1])for(const swap of [false,true]){
    const aa=a.map(n=>n*flip),bb=b.map(n=>n*flip),p=swap?[...bb,...aa]:[...aa,...bb];
    assert.equal(segmentsIntersect2d(...p),false);assert.ok(Math.abs(distSegSeg(...p)-Math.hypot(39.581,39.581))<1e-8);
  }
});
test('方向精确回退保留近乎平行的真交点、端点接触及点线情况',()=>{
  assert.equal(orientationSign(0,0,1,1,1,1+Number.EPSILON),1);
  assert.equal(orientationSign(0,0,1,1,1,1-Number.EPSILON),-1);
  assert.equal(orientationSign(0,0,1,1,2,2),0);
  assert.equal(segmentsIntersect2d(0,0,2,2,0,Number.EPSILON,2,2-Number.EPSILON),true);
  assert.equal(distSegSeg(0,0,100,100,100,100,200,100),0);
  assert.equal(distSegSeg(30,30,30,30,0,0,100,100),0);
  assert.ok(distSegSeg(30,31,30,31,0,0,100,100)>.7);
});
