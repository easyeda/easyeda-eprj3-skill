import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeRecords, nativePcbGeometry } from '../pcb-native-geometry.mjs';
import { rec } from '../p2-lib.mjs';
test('活跃记录折叠删除历史，不复活旧铜；坏JSON不是合法删除标记', () => {
  const head = rec('DOCHEAD', 1, 'h', { docType: 'PCB', uuid: 'pcb' });
  const text = [head, rec('LINE', 2, 'a', { width: 5 }), '{"type":"LINE","ticket":3,"id":"a"}|||',
    rec('LINE', 4, 'b', { width: 10 })].join('\n');
  const good = nativeRecords(text);
  assert.deepEqual(good.docs[0].recs.map(r => r.id), ['b']);
  assert.equal(good.deletions.length, 1);
  assert.equal(good.ok, true);
  const bad = nativeRecords(text + '\n{"type":"VIA","id":"v"}||{broken}|');
  assert.equal(bad.ok, false);
  assert.equal(bad.invalid.length, 1);
  assert.equal(bad.deletions.length, 1);
});
test('整份PCB文档的删除标记禁止历史铜箔复活',()=>{const file=path.join(os.tmpdir(),`deleted-pcb-${process.pid}.epcb2`);fs.writeFileSync(file,[rec('DOCHEAD',1,'h',{docType:'PCB',uuid:'pcb'}),rec('DELETE_DOC',2,'DELETE_DOC',{isDelete:true})].join('\n'));try{assert.throws(()=>nativePcbGeometry(file),/已删除/);}finally{fs.rmSync(file,{force:true});}});

test('底层组件按局部 Y 取反镜像，并从 DEVICE 回退解析封装', () => {
  const file = path.join(os.tmpdir(), `pcb-native-bottom-${process.pid}.epcb2`);
  const text = [
    rec('DOCHEAD', 1, 'h1', { docType: 'PCB', uuid: 'pcb1', client: 'c' }),
    rec('COMPONENT', 2, 'c1', { layerId: 2, x: 100, y: 50, angle: 90,
      attrs: { Designator: 'U1', Device: 'dev1' }, footprintPrimitives: true }),
    rec('PAD_NET', 3, '["PAD_NET","c1","1","p1"]', { padNet: 'N' }),
    rec('DOCHEAD', 4, 'h2', { docType: 'DEVICE', uuid: 'dev1', client: 'c' }),
    rec('META', 5, 'meta', { attributes: { Footprint: 'fp1' } }),
    rec('DOCHEAD', 6, 'h3', { docType: 'FOOTPRINT', uuid: 'fp1', client: 'c' }),
    rec('PAD', 7, 'p1', { layerId: 1, num: '1', centerX: 10, centerY: 20,
      padAngle: 30, defaultPad: { padType: 'RECT', width: 10, height: 20 }, specialPad: [] })
  ].join('\n');
  fs.writeFileSync(file, text);
  try {
    const g = nativePcbGeometry(file);
    assert.equal(g.ok, true);
    assert.equal(g.pads.length, 1);
    assert.deepEqual({ x: g.pads[0].x, y: g.pads[0].y, layer: g.pads[0].layer, ang: g.pads[0].ang },
      { x: 120, y: 60, layer: 2, ang: 60 });
  } finally { fs.rmSync(file, { force: true }); }
});

test('底层多边形保留镜像实际顶点；声明中心在铜形外时布线必须拒绝',()=>{
  const file=path.join(os.tmpdir(),`pcb-native-polygon-${process.pid}.epcb2`);
  fs.writeFileSync(file,[rec('DOCHEAD',1,'h1',{docType:'PCB',uuid:'pcb'}),rec('COMPONENT',2,'c',{layerId:2,x:100,y:50,angle:90,attrs:{Designator:'C1',Footprint:'fp'}}),rec('DOCHEAD',3,'h2',{docType:'FOOTPRINT',uuid:'fp'}),rec('PAD',4,'p',{layerId:1,num:'1',centerX:10,centerY:20,padAngle:90,specialPad:[],defaultPad:{padType:'POLYGON',path:[0,0,'L',10,0,7,8,0,5,0,0]}})].join('\n'));
  try{assert.throws(()=>nativePcbGeometry(file),/中心不在实际多边形铜内/);const g=nativePcbGeometry(file,{layoutOnly:true});assert.deepEqual(g.pads[0].polygonPoints,[[100,50],[100,60],[108,57],[105,50]]);assert.equal(g.pads[0].layer,2);assert.equal(g.pads[0].layoutEnvelopeOnly,true);}finally{fs.rmSync(file,{force:true});}
});
