import test from 'node:test';
import assert from 'node:assert/strict';
import {previewDesignatorLanes} from '../../02-pcb-generator/assets/runtime/interactive/designator-lanes.mjs';
import {attributeSha256,checkDesignatorPlacement} from '../../02-pcb-generator/assets/runtime/interactive/designator.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const seal=body=>({...body,sha256:sha256(stableStringify(Object.fromEntries(Object.entries(body).filter(([k])=>k!=='sha256'))))});
const box=(x,y,w,h)=>({x0:x-w/2,x1:x+w/2,y0:y-h/2,y1:y+h/2});
const component=(ref,x,y,w=40,h=20,angle=0)=>({ref,componentId:'part-'+ref,x,y,rotationDeg:angle,layerId:1,pads:[],nativeEnvelope:box(x,y,w,h)});
const record=c=>({type:'COMPONENT',id:c.componentId,body:{x:c.x,y:c.y,angle:c.rotationDeg,layerId:c.layerId,locked:false,attrs:{Designator:c.ref}}});
function fixture(){
  const board={outline:{bbox:box(300,300,600,600)},components:[component('lamp-bias',220,180),component('switch-filter',225,270,50,20,90),component('sense-load',218,360,36,20,270)]};
  const records=board.components.map(record),items=board.components.map((c,i)=>{
    const id='label-'+c.ref,attribute={parentId:c.componentId,key:'Designator',value:c.ref,x:c.x,y:c.y+35,layerId:3,locked:false,valueVisible:true,keyVisible:false,fontSize:16,angle:i*90};
    const r={type:'ATTR',id,body:attribute};records.push(r);
    return {id,ref:c.ref,parentId:c.componentId,componentX:c.x,componentY:c.y,attribute:structuredClone(attribute),attributeSha256:attributeSha256(r),box:box(attribute.x,attribute.y,28+i*4,12)};
  });
  return {board,group:{id:'local-column',refs:board.components.map(c=>c.ref),axis:'y'},evidence:seal({schema:'pcb-designator-bounds/v1',pcbUuid:'pcb-local',items}),source:{ok:true,invalid:[],docs:[{docType:'PCB',meta:{uuid:'pcb-local'},recs:records}]}};
}
function preview(f,options={}){return previewDesignatorLanes(f.board,f.group,f.evidence,{source:f.source,...options});}
function addObstacle(f,c){f.board.components.push(c);f.source.docs[0].recs.push(record(c));}

test('measured mixed-angle labels form a uniform column side without changing style or source',()=>{
  const f=fixture(),before=structuredClone(f),out=preview(f);
  assert.equal(out.ok,true);assert.equal(out.status,'OFFLINE_PREVIEW_ONLY');assert.equal(out.candidates.length,2);
  for(const lane of out.candidates){
    const edge=lane.side==='left'?'x1':'x0';assert.equal(new Set(lane.placements.map(p=>p.box[edge])).size,1);
    for(const p of lane.placements){
      assert.equal(checkDesignatorPlacement(f.board,{target:p.target,parameters:p.parameters},f.evidence).ok,true);
      assert.deepEqual(Object.keys(p.parameters.designator).sort(),['attributeId','expectedAttributeSha256','unit','x','y']);
      const c=f.board.components.find(c=>c.ref===p.target.ref);assert.equal(p.parameters.rotationDeg,c.rotationDeg);
    }
  }
  assert.deepEqual(f,before);assert.equal(out.pending[0].status,'NOT_VERIFIED');
});

test('blocked preferred side switches the whole column rather than scattering labels',()=>{
  const f=fixture();addObstacle(f,component('protected-body',170,270,30,260));
  const out=preview(f);assert.equal(out.candidates.length,1);assert.equal(out.candidates[0].side,'right');
  assert.ok(out.rejected.some(c=>c.side==='left'&&c.failedSample.some(x=>x.rule==='DESIGNATOR_COMPONENT_CLEARANCE')));
  addObstacle(f,component('other-body',278,270,35,260));
  const blocked=preview(f);assert.equal(blocked.candidates.length,0);assert.equal(blocked.status,'NOT_VERIFIED');assert.equal(blocked.rejected.length,2);
});

test('row previews keep a common label edge and respect actual board containment',()=>{
  const f=fixture();
  for(let i=0;i<f.board.components.length;i++){
    const c=f.board.components[i],a=f.evidence.items[i];c.x=140+i*100;c.y=40;c.nativeEnvelope=box(c.x,c.y,40,20);
    a.componentX=c.x;a.componentY=c.y;a.attribute.x=c.x;a.attribute.y=c.y+30;a.box=box(c.x,c.y+30,28,12);
    const r=f.source.docs[0].recs.find(r=>r.id===a.id);r.body=structuredClone(a.attribute);a.attributeSha256=attributeSha256(r);
    f.source.docs[0].recs[i]=record(c);
  }
  f.group.axis='x';f.evidence=seal(f.evidence);
  const out=preview(f,{gapMil:25});assert.equal(out.candidates.length,1);assert.equal(out.candidates[0].side,'positive-y');
  assert.equal(new Set(out.candidates[0].placements.map(p=>p.box.y0)).size,1);
});

test('source record, full text inventory, parent pose and unique identity all bind lane evidence',()=>{
  for(const change of [
    f=>f.evidence.items[0].box.x0++,
    f=>{f.evidence.items.pop();f.evidence=seal(f.evidence);},
    f=>{f.evidence.items.push(structuredClone(f.evidence.items[0]));f.evidence=seal(f.evidence);},
    f=>f.source.docs[0].recs.find(r=>r.type==='ATTR').body.fontSize++,
    f=>f.board.components[0].rotationDeg+=90,
    f=>f.board.components[0].x++,
    f=>{f.evidence.items[0].componentY++;f.evidence=seal(f.evidence);},
    f=>f.source.docs[0].meta.uuid='foreign-pcb',
    f=>f.source.docs[0].recs[0].body.attrs.Designator='renamed',
    f=>f.board.components[1].componentId=f.board.components[0].componentId,
    f=>f.group.refs[1]=f.group.refs[0],
    f=>f.group.refs[0]='unknown'
  ]){const f=fixture();change(f);const out=preview(f);assert.equal(out.ok,false,JSON.stringify(out));assert.equal(out.candidates.length,0);}
  const f=fixture();assert.equal(previewDesignatorLanes(f.board,f.group,f.evidence).ok,false);
});

test('locked or duplicate visible designators cannot be silently skipped',()=>{
  for(const mode of ['locked','hidden','duplicate','hidden-duplicate','value','component-locked']){
    const f=fixture(),r=f.source.docs[0].recs.find(r=>r.type==='ATTR'),item=f.evidence.items[0];
    if(mode==='locked')r.body.locked=true;
    if(mode==='component-locked')f.source.docs[0].recs[0].body.locked=true;
    if(mode==='hidden')r.body.valueVisible=false;
    if(mode==='value')r.body.value='not-the-parent';
    if(mode==='duplicate'){const duplicate=structuredClone(r);duplicate.id+='-2';f.source.docs[0].recs.push(duplicate);f.evidence.items.push({...structuredClone(item),id:duplicate.id,attributeSha256:attributeSha256(duplicate)});}
    if(mode==='hidden-duplicate'){const duplicate=structuredClone(r);duplicate.id+='-hidden';duplicate.body.valueVisible=false;f.source.docs[0].recs.push(duplicate);}
    item.attribute=structuredClone(r.body);item.attributeSha256=attributeSha256(r);f.evidence=seal(f.evidence);
    const out=preview(f);assert.equal(out.candidates.length,0,mode);assert.equal(out.ok,false,mode);
  }
});

test('all measured visible text, including fixed sibling text, participates in lane clearance',()=>{
  const f=fixture(),c=f.board.components[0],attribute={parentId:c.componentId,key:'Value',value:'filter',x:179,y:180,layerId:3,locked:false,valueVisible:true,keyVisible:false,fontSize:16,angle:0};
  const r={type:'ATTR',id:'extra-value',body:attribute};f.source.docs[0].recs.push(r);
  f.evidence.items.push({id:r.id,parentId:c.componentId,ref:c.ref,componentX:c.x,componentY:c.y,attribute,attributeSha256:attributeSha256(r),box:box(179,180,28,12)});f.evidence=seal(f.evidence);
  const out=preview(f);assert.equal(out.candidates.length,1);assert.equal(out.candidates[0].side,'right');
  assert.ok(out.rejected[0].failedSample.some(c=>c.rule==='DESIGNATOR_TEXT_CLEARANCE'));
});

test('final group poses use actual rotated envelopes and translate only sibling text coordinates',()=>{
  const f=fixture(),poses=Object.fromEntries(f.board.components.map((c,i)=>[c.ref,{x:300,y:180+i*90,rotation:90,layer:1}]));
  const out=preview(f,{poses});assert.equal(out.ok,true);assert.ok(out.candidates.length);
  for(const c of out.candidates)for(const p of c.placements){assert.equal(p.parameters.x,300);assert.equal(p.parameters.rotationDeg,90);}
  assert.equal(preview(f,{poses:{...poses,alien:{x:0,y:0,rotation:0,layer:1}}}).ok,false);
  assert.equal(preview(f,{poses:{...poses,[f.group.refs[0]]:{...poses[f.group.refs[0]],layer:2}}}).ok,false);
  assert.equal(preview(f,{clearanceMil:1}).ok,false);assert.equal(preview(f,{gapMil:1}).ok,false);
});

test('same-face and through-hole obstacles are checked while opposite-face SMT stays separate',()=>{
  const f=fixture(),c=component('back-only',170,270,30,260);c.layerId=2;addObstacle(f,c);
  const a=preview(f);assert.equal(a.candidates.length,2);
  c.pads.push({padNumber:'1',x:170,y:270,w:8,h:8,layerId:12,through:true});
  const b=preview(f);assert.equal(b.candidates.length,1);assert.equal(b.candidates[0].side,'right');
});
