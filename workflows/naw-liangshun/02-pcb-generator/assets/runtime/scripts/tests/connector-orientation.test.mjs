import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inferMatingDirection,resolveConnectorOrientations,verifyConnectorOrientations,worldMatingDirection } from '../../workflow/lib/connector-orientation.mjs';
import {nativePcbGeometry} from '../pcb-native-geometry.mjs';
import {rec} from '../p2-lib.mjs';
import {planLayout,verifyLayout} from '../../workflow/lib/layout-only.mjs';
const source=JSON.parse(fs.readFileSync(new URL('./fixtures/connector-orientation.json',import.meta.url),'utf8'));
const fixture=()=>structuredClone(source);
const comp=(data,ref)=>data.docs[0].recs.find(r=>r.body.attrs.Designator===ref).body;
const fp=(data,ref)=>data.docs.find(d=>d.meta?.uuid===comp(data,ref).attrs.Footprint);
const circuit=(items)=>({pcb:{connectors:items}});

test('真实封装：排针、卡槽和USB由端子排与壳体关系推断方向，排除定位孔与壳体焊脚',()=>{
  const data=fixture(),before=JSON.stringify(data);
  const j=inferMatingDirection(fp(data,'J1')),card=inferMatingDirection(fp(data,'CARD')),usb=inferMatingDirection(fp(data,'USB'));
  assert.deepEqual(j.localDirection,[0,1]);assert.equal(j.signalPads.length,20);assert.equal(j.rows,2);
  assert.deepEqual(card.localDirection,[0,-1]);assert.deepEqual(card.signalPads,['1','2','3','4','5','6','7','8','9']);
  assert.deepEqual(usb.localDirection,[0,-1]);assert.deepEqual(usb.signalPads,['1','2','3','4','5']);
  assert.equal(JSON.stringify(data),before);
});

test('旧版真实布局会发现J1与CARD朝内，USB通过；旋转后独立读回通过',()=>{
  const data=fixture(),c=circuit([{ref:'J1',edge:'min-y'},{ref:'CARD',edge:'max-y'},{ref:'USB',edge:'min-y'}]);
  const r=resolveConnectorOrientations(data,c);assert.equal(r.ok,true);assert.equal(r.aligned,false);
  assert.deepEqual(r.connectors.map(c=>c.rotation),[180,180,0]);
  assert.equal(verifyConnectorOrientations(data,c).ok,false);
  for(const item of r.connectors)comp(data,item.ref).angle=item.rotation;
  assert.equal(verifyConnectorOrientations(data,c).ok,true);
  comp(data,'CARD').angle=90;assert.equal(verifyConnectorOrientations(data,c).ok,false);
});

test('四条板边以坐标外法线求旋转，屏幕上下或位号不参与判断',()=>{
  const data=fixture();
  for(const [edge,expected]of [['min-x',90],['max-x',270],['min-y',180],['max-y',0]]){
    const r=resolveConnectorOrientations(data,circuit([{ref:'J1',edge}]));assert.equal(r.connectors[0].rotation,expected);
  }
});

test('底层先镜像局部Y再旋转，不能直接沿用顶层接口角度',()=>{
  const data=fixture();comp(data,'J1').layerId=2;
  const r=resolveConnectorOrientations(data,circuit([{ref:'J1',edge:'min-y'}]));assert.equal(r.connectors[0].rotation,0);assert.equal(r.aligned,true);
  assert.deepEqual(worldMatingDirection([0,1],0,2),[0,-1]);
});

test('对称焊盘和外形不能认定开口；显式Z向插接独立处理',()=>{
  const data=fixture(),f=fp(data,'J1');
  f.recs=f.recs.filter(r=>r.type!=='POLY');f.recs.push({type:'POLY',body:{layerId:3,path:[-100,-100,'L',1000,-100,1000,200,-100,200,-100,-100]}});
  const c=circuit([{ref:'J1',edge:'min-y'}]),r=resolveConnectorOrientations(data,c);
  assert.equal(r.ok,false);assert.match(r.checks[0].reason,/对称/);
  c.pcb.connectors[0].matingAxis='z';assert.equal(verifyConnectorOrientations(data,c).ok,true);
});

test('反向入卡等例外支持带来源的显式局部方向，并核对封装身份',()=>{
  const data=fixture(),item={ref:'CARD',edge:'max-y',matingDirection:[0,1],orientationEvidence:'manufacturer mating drawing / reviewed geometry',expectedFootprint:comp(data,'CARD').attrs.Footprint};
  assert.equal(resolveConnectorOrientations(data,circuit([item])).connectors[0].rotation,0);
  const absent={...item,orientationEvidence:''};assert.equal(resolveConnectorOrientations(data,circuit([absent])).ok,false);
  const wrong={...item,expectedFootprint:'different-footprint'};assert.match(resolveConnectorOrientations(data,circuit([wrong])).checks[0].reason,/不匹配/);
});

test('显式角度冲突、缺壳体或选错端子排均阻止自动猜测',()=>{
  const data=fixture();
  assert.match(resolveConnectorOrientations(data,circuit([{ref:'J1',edge:'min-y',rotation:0}])).checks[0].reason,/冲突/);
  assert.equal(resolveConnectorOrientations(data,circuit([{ref:'CARD',edge:'max-y',signalPads:['14','15']}])).ok,false);
  fp(data,'USB').recs=fp(data,'USB').recs.filter(r=>r.type!=='POLY');
  assert.match(resolveConnectorOrientations(data,circuit([{ref:'USB',edge:'min-y'}])).checks[0].reason,/缺可用壳体/);
});

test('自动板边按接口实际位置选择，不能用开口方向挑一个虚拟板边来放行朝内接口',()=>{
  const data=fixture();Object.assign(comp(data,'J1'),{x:1500,y:10,angle:0});
  const c=circuit([{ref:'J1',edge:'auto'}]);c.pcb.outline=[0,0,'L',4000,0,4000,4000,0,4000,0,0];
  const r=resolveConnectorOrientations(data,c);assert.equal(r.connectors[0].edge,'top');assert.equal(r.aligned,false);assert.equal(r.connectors[0].rotation,180);
});

test('先旋转真实焊盘/外形再排布，45度初始角不会导致旋转包围盒膨胀或读回碰撞',()=>{
  const file=path.join(os.tmpdir(),`connector-layout-${process.pid}.epcb2`),data=fixture();
  const c={components:['J1','CARD','USB'].map(ref=>({ref,part:ref})),nets:[],pcb:{layoutOnly:true,layers:4,positions:{},lockedRefs:[],outline:[0,0,'L',4000,0,4000,4000,0,4000,0,0],connectors:[{ref:'J1',edge:'min-y'},{ref:'USB',edge:'min-y'},{ref:'CARD',edge:'max-y'}]}};
  const save=()=>{let id=1;const rows=[];for(const d of data.docs){rows.push(rec('DOCHEAD',id++,'head',{...d.meta,docType:d.docType,uuid:d.meta?.uuid||'board'}));for(const r of d.recs)rows.push(rec(r.type,id++,String(id),r.body));if(d.docType==='PCB')rows.push(rec('POLY',id++,'outline',{layerId:11,path:c.pcb.outline}));}fs.writeFileSync(file,rows.join('\n'));return nativePcbGeometry(file,{layoutOnly:true});};
  try{
    for(const r of data.docs[0].recs)r.body.angle=0;
    const first=planLayout(save(),c);
    for(const r of data.docs[0].recs)r.body.angle=45;
    const rotated=planLayout(save(),c);
    for(const ref of ['J1','CARD','USB']){const a=first.positions[ref],b=rotated.positions[ref];assert.ok(Math.hypot(a.x-b.x,a.y-b.y)<.11);assert.equal(a.rotation,b.rotation);Object.assign(comp(data,ref),{x:b.x,y:b.y,angle:b.rotation});}
    const readback=save();assert.equal(verifyLayout(readback,c).ok,true);assert.equal(verifyConnectorOrientations(readback,c).ok,true);
  }finally{fs.rmSync(file,{force:true});}
});
