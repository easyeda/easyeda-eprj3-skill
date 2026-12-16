import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeFootprintBoundaries} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-boundary.mjs';
import {copperBoundaryCheck} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {footprintPadCopperIslands,footprintCopperMaterialClear} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-regions.mjs';
import {excludeFootprintBoundaries} from '../../02-pcb-generator/assets/runtime/scripts/pcb-pour-footprint-inset.mjs';
import {insetOrthogonalOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-orthogonal-inset.mjs';
import {outlinePointInset} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const trace=(x1,y1,x2,y2)=>({net:'N',layerId:1,widthMil:8,x1,y1,x2,y2});
function fixture({angle=0,layerId=1,origin=[0,0]}={}){
  return {docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[{type:'COMPONENT',id:'part',body:{x:500,y:500,angle,layerId,attrs:{Designator:'PORT',Footprint:'fp'}}}]},
    {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[{type:'CANVAS',id:'canvas',body:{originX:origin[0],originY:origin[1]}},
      {type:'FILL',id:'hole',body:{layerId:12,path:[['CIRCLE',origin[0]+100,origin[1]+50,15]],width:.2,fillStyle:'SOLID',netName:'',networkList:[],refs:[],isBridgingCopper:false}}]}]};
}

test('native MULTI circle is a conservative closed material cutout after origin, mirror and rotation',()=>{
  for(const angle of [0,37,90,270])for(const layerId of [1,2]){
    const b=nativeFootprintBoundaries(fixture({angle,layerId,origin:[137,-55]}));
    assert.equal(b.ok,true,b.reason);assert.equal(b.items.length,1);
    const disk=b.items[0].conservativeCircularCutout;
    const t=angle*Math.PI/180,y=layerId===2?-50:50;
    assert.ok(Math.abs(disk.center[0]-(500+100*Math.cos(t)-y*Math.sin(t)))<1e-7);
    assert.ok(Math.abs(disk.center[1]-(500+100*Math.sin(t)+y*Math.cos(t)))<1e-7);
    assert.equal(disk.radiusMil,15.1);assert.equal(b.regions[0].status,'CLOSED_CUTOUT');
    const [x,cy]=disk.center;
    assert.equal(copperBoundaryCheck(outline,trace(x-5,cy,x+5,cy),0,b).status,'FAIL');
    assert.equal(copperBoundaryCheck(outline,{x,y:cy,diameterMil:12},0,b).status,'FAIL');
    assert.equal(footprintCopperMaterialClear(b,trace(x-5,cy,x+5,cy)),false);
    assert.equal(footprintCopperMaterialClear(b,{x,y:cy,diameterMil:12}),false);
  }
});

test('circle exclusion checks full copper and exact conservative tangent clearance',()=>{
  const b=nativeFootprintBoundaries(fixture());
  for(const layerId of [1,2,15,16]){
    assert.equal(copperBoundaryCheck(outline,{...trace(560,550,640,550),layerId},12,b).status,'FAIL');
    assert.equal(copperBoundaryCheck(outline,{...trace(560,581.1,640,581.1),layerId},12,b).status,'PASS');
    assert.equal(copperBoundaryCheck(outline,{...trace(560,581.099,640,581.099),layerId},12,b).status,'FAIL');
  }
  assert.equal(copperBoundaryCheck(outline,{x:633.1,y:550,diameterMil:12},12,b).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,{x:633.099,y:550,diameterMil:12},12,b).status,'FAIL');
});

test('flat and singleton-nested native CIRCLE paths yield identical protected cutout evidence',()=>{
  for(const angle of [0,90,37])for(const layerId of [1,2]){
    const raw=fixture({angle,layerId,origin:[137,-55]}),nested=nativeFootprintBoundaries(raw);
    raw.docs[1].recs[1].body.path=raw.docs[1].recs[1].body.path[0];
    assert.deepEqual(nativeFootprintBoundaries(raw),nested);
  }
});

test('flat CIRCLE paths retain strict identity, metadata and shape refusal',()=>{
  for(const changes of [{netName:'GND'},{fillStyle:'NONE'},{isBridgingCopper:true},{networkList:['N']},{refs:['id']},
    {path:['CIRCLE',0,0,-1]},{path:['CIRCLE',0,0,15,'CIRCLE',1,1,5]},{path:['CIRCLE',0,0,15,0]},
    {path:['CIRCLE',0,0,NaN]},{path:['CIRCLE',0,0]},{path:['ELLIPSE',0,0,15]},{width:NaN}]){
    const raw=fixture();raw.docs[1].recs[1].body.path=raw.docs[1].recs[1].body.path[0];
    Object.assign(raw.docs[1].recs[1].body,changes);assert.equal(nativeFootprintBoundaries(raw).ok,false);
  }
});

test('circular cutouts never gain exact pad island proof from their bounding square',()=>{
  const b=nativeFootprintBoundaries(fixture());
  for(const polygon of [[[570,520],[630,520],[630,580],[570,580]],[[590,540],[610,540],[610,560],[590,560]],[[610,560],[620,560],[620,570],[610,570]]]){
    const r=footprintPadCopperIslands(b,polygon);assert.equal(r.status,'NOT_VERIFIED');assert.equal(r.islands,undefined);
  }
  const untouched=footprintPadCopperIslands(b,[[100,100],[120,100],[120,120],[100,120]]);
  assert.equal(untouched.status,'PASS');assert.equal(untouched.islands.length,1);
});

test('multiple circles in one footprint remain independent closed exclusions',()=>{
  const raw=fixture(),other=structuredClone(raw.docs[1].recs[1]);
  other.id='hole2';other.body.path=[['CIRCLE',-100,50,15]];raw.docs[1].recs.push(other);
  const b=nativeFootprintBoundaries(raw);assert.equal(b.ok,true,b.reason);assert.equal(b.regions.length,2);
  assert.ok(b.regions.every(r=>r.status==='CLOSED_CUTOUT'));
});

test('unknown or compound MULTI fill geometry fails closed',()=>{
  for(const changes of [{netName:'GND'},{fillStyle:'NONE'},{isBridgingCopper:true},{networkList:['N']},{refs:['id']},
    {path:[['CIRCLE',0,0,-1]]},{path:[['CIRCLE',0,0,15],['CIRCLE',0,0,5]]},{path:[[0,0,'L',1,1]]},{width:NaN}]){
    const raw=fixture();Object.assign(raw.docs[1].recs[1].body,changes);assert.equal(nativeFootprintBoundaries(raw).ok,false);
  }
});

test('interior circular cutout makes a declared conservative notch to nearest pour edge',()=>{
  const b=nativeFootprintBoundaries(fixture()),p=excludeFootprintBoundaries(insetOrthogonalOutline(outline,20),b,12);
  assert.equal(p.ok,true,p.reason);assert.equal(p.circularCutoutNotches.length,1);
  assert.equal(p.circularCutoutNotches[0].edge,'x1');
  assert.match(p.circularCutoutNotches[0].method,/conservative.*nearest/);
  assert.ok(outlinePointInset(p.outline,600,550)<0);
  assert.ok(outlinePointInset(p.outline,800,550)<0);
  assert.ok(outlinePointInset(p.outline,800,600)>0);
  assert.ok(outlinePointInset(p.outline,500,550)>0);
});
