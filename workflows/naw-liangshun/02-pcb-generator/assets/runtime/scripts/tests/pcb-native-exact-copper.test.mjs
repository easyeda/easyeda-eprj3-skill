import test from 'node:test';import assert from 'node:assert/strict';
import {prepareExactCopperPatch} from '../pcb-native-exact-copper.mjs';import {nativeRecords} from '../pcb-native-geometry.mjs';import {rec} from '../p2-lib.mjs';
const fixture=()=>[rec('DOCHEAD',1,'p',{docType:'PCB',uuid:'p'}),rec('LINE',2,'old',{netName:'DATA',layerId:1,startX:0,startY:0,endX:1,endY:0,width:8}),rec('VIA',3,'via',{netName:'DATA',x:10,y:10}),rec('COMPONENT',4,'component',{attrs:{Designator:'IO_A'},x:0,y:0}), '',rec('DOCHEAD',5,'fp',{docType:'FOOTPRINT',uuid:'f'}),rec('PAD',6,'pad',{x:0,y:0})].join('\r\n');
const lines=[{net:'DATA',layer:1,x1:0,y1:0,x2:100.0000004,y2:0,w:8}],options={lines,nets:['DATA'],groundNets:['RETURN'],copperLayers:[1,2],assess:()=>({ok:true})};
test('精确铜适配保留非走线记录与历史，并保留末条LINE后的原生文档分隔',()=>{
 const text=fixture(),r=prepareExactCopperPatch(text,options),parsed=nativeRecords(r.text),main=parsed.docs[0];assert.equal(main.recs.filter(r=>r.type==='LINE').length,1);assert.equal(main.recs.find(r=>r.type==='LINE').body.endX,100.0000004);
 assert.ok(parsed.deletions.some(d=>d.id==='old'));assert.equal(main.recs.find(r=>r.id==='via').body.x,10);assert.equal(main.recs.find(r=>r.id==='component').body.attrs.Designator,'IO_A');assert.equal(parsed.docs[1].recs[0].id,'pad');
 assert.match(r.text,/\|\r\n\r\n\{"type":"DOCHEAD","ticket":5/);assert.match(r.proof.status,/REQUIRES_NATIVE/);
});
test('没有独立验收、含普通地线、外来铜或过期泪滴时拒绝',()=>{
 assert.throws(()=>prepareExactCopperPatch(fixture(),{...options,assess:()=>({ok:false})}),/acceptance/);
 assert.throws(()=>prepareExactCopperPatch(fixture(),{...options,lines:[{...lines[0],net:'RETURN'}]}),/LINE/);
 assert.throws(()=>prepareExactCopperPatch(fixture().replace('"netName":"DATA"','"netName":"OTHER"'),options),/Foreign/);
 const text=fixture().replace('\r\n\r\n', '\r\n'+rec('FILL',7,'tear',{layerId:1})+'\r\n\r\n');assert.throws(()=>prepareExactCopperPatch(text,options),/Derived/);
});
