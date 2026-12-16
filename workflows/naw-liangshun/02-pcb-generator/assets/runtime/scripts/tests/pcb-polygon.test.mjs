import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {validateSimplePolygon,validateConvexPolygon,polygonSignedDistance} from '../pcb-polygon.mjs';
import {padDist,segmentPadDistance,pcbLocalCheck} from '../p2-pcbmaze.mjs';
import {nativePcbGeometry} from '../pcb-native-geometry.mjs';
import {rec} from '../p2-lib.mjs';
import {nativeTeardrops} from '../pcb-plane.mjs';
import {junctionTeardropCoverage} from '../pcb-detail-quality.mjs';
import {brokenSignalNets} from '../pcb-connectivity.mjs';
import {verifyRequiredPcbQuality} from '../pcb-required-quality.mjs';
const vertices=[[-20,-10],[12,-10],[20,-2],[20,2],[12,10],[-20,10]];
const notched=[[0,0],[40,0],[40,10],[10,10],[10,30],[40,30],[40,40],[0,40]];
test('simple concave copper preserves free notch and solid arms in both windings',()=>{
  for(const points of [notched,[...notched].reverse()]){
    assert.equal(validateSimplePolygon(points),points);
    assert.throws(()=>validateConvexPolygon(points));
    assert.equal(polygonSignedDistance(25,20,points),10);
    assert.equal(polygonSignedDistance(5,20,points),-5);
    assert.equal(polygonSignedDistance(10,20,points),0);
    const p={shape:'POLYGON',polygonPoints:points};
    assert.equal(segmentPadDistance({x1:20,y1:20,x2:35,y2:20},p),10);
    assert.equal(segmentPadDistance({x1:5,y1:-5,x2:5,y2:45},p),0);
  }
});
test('simple polygon rejects crossings, touches, repeated edges and zero area',()=>{
  for(const ps of [[[0,0],[10,10],[0,10],[10,0]],[[0,0],[10,0],[5,0],[5,10],[0,10]],[[0,0],[10,0],[10,0],[0,10]],[[0,0],[1,1],[2,2]]])assert.throws(()=>validateSimplePolygon(ps));
});
test('native concave pad preserves bottom reflection and rotation; rejects anchors in notch',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-concave-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const f=path.join(dir,'board.epcb2');
  const write=(x,y)=>fs.writeFileSync(f,[rec('DOCHEAD',1,'h1',{docType:'PCB',uuid:'pcb'}),rec('COMPONENT',2,'c',{layerId:2,x:100,y:50,angle:90,attrs:{Designator:'REG_A',Footprint:'fp'}}),rec('DOCHEAD',3,'h2',{docType:'FOOTPRINT',uuid:'fp'}),rec('PAD',4,'p',{layerId:1,num:'1',centerX:x,centerY:y,padAngle:0,specialPad:[],defaultPad:{padType:'POLYGON',path:[...notched[0],'L',...notched.slice(1).flat(),...notched[0]]}})].join('\n'));
  write(5,20);const p=nativePcbGeometry(f).pads[0];
  assert.equal(p.layoutEnvelopeOnly,false);assert.equal(p.layer,2);
  assert.deepEqual(p.polygonPoints,notched.map(([x,y])=>[100+y,50+x]));
  assert.ok(padDist(p.rx,p.ry,p)<0);assert.ok(padDist(120,75,p)>0);
  write(25,20);assert.throws(()=>nativePcbGeometry(f),/REG_A:1/);
});
test('final copper quality accepts exact concave contours but refuses invalid or layout-only shapes',()=>{
  const p={id:'P',k:'REG_A:1',ref:'REG_A',num:'1',net:'N',shape:'POLYGON',polygonPoints:notched,x:5,y:20,hw:35,hh:20,ang:0,layer:1};
  const raw={pads:[p],lines:[],vias:[],tears:[],solidFills:[],pours:[],fills:[],copperLayers:[1,2],unsupportedCopper:[]};
  const circuit={nets:[{name:'N',pins:['REG_A.1']}],pcb:{gndByPour:false}};
  const check=pad=>verifyRequiredPcbQuality({...raw,pads:[pad]},circuit,{requireCold:false});
  assert.ok(check(p).checks.some(c=>c.rule==='NATIVE_COPPER_DIMENSIONS'&&c.status==='PASS'));
  for(const pad of [{...p,layoutEnvelopeOnly:true},{...p,polygonPoints:[[0,0],[10,10],[0,10],[10,0]]}])
    assert.equal(check(pad).checks.find(c=>c.rule==='SUPPORTED_PAD_POLYGONS')?.status,'NOT_VERIFIED');
});
const pad=(k,x)=>({k,id:k,ref:k.split(':')[0],num:'1',net:'N',x,y:50,hw:20,hh:10,ang:0,layer:1,multi:true,shape:'POLYGON',polygonPoints:vertices.map(([a,b])=>[a+x,b+50])});
test('凸多边形距离使用真实斜边，旋转平移后不退回外接矩形',()=>{
  validateConvexPolygon(vertices);const p=pad('A:1',50);
  assert.ok(padDist(69,59,p)>0);assert.ok(padDist(50,50,p)<0);
  assert.ok(segmentPadDistance({x1:68,y1:58,x2:71,y2:59},p)>0);
  const rotated={...p,x:150,y:100,ang:90,polygonPoints:p.polygonPoints.map(([x,y])=>[200-y,50+x])};
  assert.equal(padDist(141,119,rotated),padDist(69,59,p));
  assert.equal(polygonSignedDistance(0,0,vertices),-10);
});
test('自交、凹形、非数值与退化多边形拒绝，不以包围盒放行',()=>{
  for(const ps of [[[0,0],[10,10],[0,10],[10,0]],[[0,0],[10,0],[3,3],[10,10],[0,10]],[[0,0],[1,1],[2,2]],[[0,0],[NaN,1],[2,0]]])assert.throws(()=>validateConvexPolygon(ps));
});
test('合法底层凸多边形原生解析保留全部顶点及实际镜像，允许布线铜形验证',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-poly-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const f=path.join(dir,'board.epcb2');
  fs.writeFileSync(f,[rec('DOCHEAD',1,'h1',{docType:'PCB',uuid:'pcb'}),rec('COMPONENT',2,'c',{layerId:2,x:100,y:50,angle:90,attrs:{Designator:'Q1',Footprint:'fp'}}),rec('DOCHEAD',3,'h2',{docType:'FOOTPRINT',uuid:'fp'}),rec('PAD',4,'p',{layerId:1,num:'1',centerX:4,centerY:3,padAngle:90,specialPad:[],defaultPad:{padType:'POLYGON',path:[0,0,'L',10,0,7,8,0,5,0,0]}})].join('\n'));
  const p=nativePcbGeometry(f).pads[0];assert.equal(p.layoutEnvelopeOnly,false);assert.equal(p.layer,2);assert.deepEqual(p.polygonPoints,[[100,50],[100,60],[108,57],[105,50]]);assert.ok(padDist(p.rx,p.ry,p)<0);
});
test('多边形焊盘的泪滴按真实投影、搭接与净空逐出口验收；删除一个不能通过',()=>{
  const data={pads:[pad('A:1',50),pad('B:1',170)],lines:[{id:'L',net:'N',layer:1,x1:50,y1:50,x2:170,y2:50,w:8}],vias:[],outlineSegs:[],bounds:{minX:0,minY:0,maxX:230,maxY:100}};
  const plan=nativeTeardrops(data);assert.equal(plan.ok,true,JSON.stringify(plan.missing));assert.equal(plan.tears.length,2);
  const tears=plan.tears.map((t,i)=>({...t,id:'T'+i,source:'FILL'}));assert.equal(junctionTeardropCoverage(data,tears).ok,true);assert.equal(junctionTeardropCoverage(data,tears.slice(1)).ok,false);
  assert.equal(pcbLocalCheck(data).ok,true);assert.deepEqual(brokenSignalNets(data),[]);
});
