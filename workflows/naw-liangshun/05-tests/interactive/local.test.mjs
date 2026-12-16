import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildLocalPlan, ownedLineIds, ownedViaIds, verifyLocal,verifyLocalNativePours } from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {unaffectedObjectsMatch} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import { physicalHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
const constraints={pcb:{layers:2,signalWidthMil:10,clearanceMil:8,edgeClearanceMil:20,groundNets:['RETURN'],
  localRepair:{maxRemovedLines:4,maxAddedLines:6,maxAreaMil2:200000}}};
const line=(id,x1,y1,x2,y2)=>({id,net:'S',layerId:1,x1,y1,x2,y2,widthMil:10});
const board=()=>({copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},components:[{ref:'X',pads:[
  {padNumber:'1',net:'S',layerId:1,x:100,y:100,hw:10,hh:10},
  {padNumber:'2',net:'S',layerId:1,x:300,y:100,hw:10,hh:10}]}],lines:[line('old',100,100,300,100)],vias:[],pours:[]});
const parameters=()=>({net:'S',lineIds:['old'],x0:80,y0:80,x1:320,y1:220,widthMil:10,unit:'mil',
  segments:[line(undefined,100,100,100,200),line(undefined,100,200,300,200),line(undefined,300,200,300,100)]
    .map(({id,...x})=>x)});
const plan=(b=board(),P=parameters(),owned=new Set(['old']))=>buildLocalPlan(b,constraints,P,{taskId:'local-fixture',revision:4,owned});

test('local planning preserves the actual board and validates a complete replacement tree',()=>{
  const b=board(),before=structuredClone(b),p=plan(b);assert.deepEqual(b,before);assert.equal(p.segments.length,3);
});
test('local replacement rejects a tiny terminal segment before any native operation',()=>{
  const p=parameters();p.segments.push({net:'S',layerId:1,x1:300,y1:100,x2:300.024,y2:100,widthMil:10});
  assert.throws(()=>plan(board(),p),/0.6mil/);
});

const via=(id,x,y,net='S')=>({id,net,x,y,diameterMil:24,holeMil:12});
function viaFixture() {
  const b=board();
  b.vias=[via('old-via',200,100),via('kept-via',100,100),via('later-via',700,700,'LATER')];
  b.lines.push({...line('later-line',700,700,800,700),net:'LATER'});
  const P={...parameters(),viaIds:['old-via'],vias:[{x:200,y:200,diameterMil:24,holeMil:12}]};
  const c=structuredClone(constraints);Object.assign(c.pcb.localRepair,{maxRemovedVias:1,maxAddedVias:1});
  const options={taskId:'local-fixture',revision:4,owned:new Set(['old']),ownedVias:new Set(['old-via']),
    unlocked:{lineIds:['old','later-line'],viaIds:['old-via','kept-via','later-via']}};
  return {b,P,c,options};
}
const viaPlan=f=>buildLocalPlan(f.b,f.c,f.P,f.options);
const viaAfter=(f,p)=>({...f.b,lines:[...f.b.lines.filter(l=>l.net!=='S'),...p.segments.map((l,i)=>({...l,id:'new-'+i}))],
  vias:[...f.b.vias.filter(v=>v.id!=='old-via'),{...p.vias[0],id:'new-via'}]});
test('local via replacement requires explicit bounds, ownership and current native unlock proof',()=>{
  const f=viaFixture(),p=viaPlan(f);assert.equal(p.beforeVias[0].id,'old-via');assert.equal(p.vias[0].net,'S');
  for(const mutate of [x=>delete x.c.pcb.localRepair.maxRemovedVias,x=>x.options.ownedVias.clear(),
    x=>x.options.unlocked.viaIds=[],x=>x.options.unlocked.lineIds=[],x=>x.P.viaIds=['old-via','old-via'],
    x=>x.P.viaIds=['later-via'],x=>x.b.vias[0].locked=true,x=>x.P.vias[0].x=1000,
    x=>x.P.vias[0].net='OTHER',x=>x.P.vias[0].holeMil=30]) {
    const changed=viaFixture();mutate(changed);assert.throws(()=>viaPlan(changed));
  }
});
test('via replacement rejects floating additions, drill collisions and disconnections',()=>{
  const floating=viaFixture();floating.P.vias[0].x=250;floating.P.vias[0].y=150;
  assert.throws(()=>viaPlan(floating),/悬空/);
  const hole=viaFixture();hole.P.vias[0].x=100;hole.P.vias[0].y=100;
  hole.b.nativeHoleRules={supported:true,holeClearanceMil:6};assert.throws(()=>viaPlan(hole),/孔距/);
  const disconnected=viaFixture();disconnected.P.segments.at(-1).layerId=2;assert.throws(()=>viaPlan(disconnected),/连通/);
});
test('readback proves deleted and added vias while retaining same-net and later independent copper',()=>{
  const f=viaFixture(),p=viaPlan(f),after=viaAfter(f,p);
  assert.equal(verifyLocal(f.b,after,p).ok,true);
  for(const mutate of [x=>x.vias.push(f.b.vias[0]),x=>x.vias[0].id='remapped-kept',x=>x.vias[1].x++,
    x=>x.vias.at(-1).holeMil++,x=>x.vias.push({...x.vias.at(-1),id:'duplicate'}),x=>x.lines[0].widthMil++]) {
    const bad=structuredClone(after);mutate(bad);assert.equal(verifyLocal(f.b,bad,p).ok,false);
  }
  const restored=structuredClone(f.b);restored.lines.find(l=>l.id==='old').id='restored-line';restored.vias[0].id='restored-via';
  assert.equal(verifyLocal(f.b,restored,p,{rollback:true}).ok,true);
  restored.vias[0].x++;assert.equal(verifyLocal(f.b,restored,p,{rollback:true}).ok,false);
});
test('native collinear merging preserves the complete requested copper union without allowing stubs or wider copper',()=>{
  const b=board(),p=plan(b),after={...b,lines:[{...p.segments[0],id:'left'},
    {...p.segments[1],x2:200,id:'split-a'},{...p.segments[1],x1:200,id:'split-b'},
    {...p.segments.at(-1),id:'right'}]};
  assert.equal(verifyLocal(b,after,p).ok,true);
  after.lines[2].x2=301;assert.equal(verifyLocal(b,after,p).ok,false);after.lines[2].x2=300;
  after.lines[1].widthMil=11;assert.equal(verifyLocal(b,after,p).ok,false);
});
test('via ownership excludes preexisting IDs and records verified compensation remaps',()=>{
  const image={lines:[],vias:[via('existing',100,100)]};
  const ops=[{kind:'prepare',operationId:'op',requestHash:'h',beforeEvidence:'before',beforePhysicalHash:physicalHash(image)},
    {kind:'commit',operationId:'op',requestHash:'h',diff:{createdViaIds:['new','existing']}},
    {kind:'rollback',verified:true,removedViaIds:['new'],restoredViaIds:['restored']}];
  assert.deepEqual([...ownedViaIds(ops,()=>({board:image}))],['restored']);
});

const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function nativeLocal({fault,drift=false,partialDelete=false,locked=false,restoreFailure=false,poured=false,rebuildFailure=false,
  rounded=false,refreshFailure,sourceIssue,footprintVia=false}={}) {
  const f=viaFixture();if(poured)pourFixture(f);
  if(rounded)Object.assign(f.b.vias[0],{diameterMil:19.7,holeMil:12.1});
  const p=viaPlan(f),deleted={lines:[],vias:[]},refreshed=[];let lines=structuredClone(f.b.lines),vias=structuredClone(f.b.vias),seq=0,deletes=0,rebuilds=0,doneCalls=0;
  if(drift)vias[0].x++;
  const line=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,
    getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,
    getState_LineWidth:()=>l.widthMil,getState_PrimitiveLock:()=>false});
  const nativeVia=v=>{
    let exact=false;
    return {getState_PrimitiveId:()=>exact&&refreshFailure==='identity'?'changed-id':v.id,getState_Net:()=>v.net,getState_X:()=>v.x,getState_Y:()=>v.y,
      getState_Diameter:()=>rounded&&!exact&&v.id==='old-via'?19.8:v.diameterMil,
      getState_HoleDiameter:()=>rounded&&!exact&&v.id==='old-via'?12.2:v.holeMil,getState_PrimitiveLock:()=>locked,
      isAsync:()=>refreshFailure!=='sync'&&!(exact&&refreshFailure==='mode'),
      reset:refreshFailure==='missing'?undefined:async()=>{refreshed.push(v.id);if(refreshFailure==='reject')throw Error('reset failed');exact=true;},
      done:async()=>{doneCalls++;throw Error('read refresh must never write');}};
  };
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
  const documentSource=()=>{
    if(sourceIssue==='unavailable')throw Error('source unavailable');
    const header=row('DOCHEAD','head',{docType:'PCB',uuid:sourceIssue==='wrong-board'?'other':'pcb'});
    let rows=vias.filter(v=>!footprintVia||v.id!=='kept-via').map(v=>row('VIA',v.id,{}));
    if(sourceIssue==='missing-selected')rows=rows.filter(row=>!row.includes('old-via'));
    if(sourceIssue==='duplicate')rows.push(rows[0]);
    if(sourceIssue==='absent-api')rows.push(row('VIA','absent',{}));
    if(sourceIssue==='malformed')rows.push('invalid');
    if(sourceIssue==='multiple-boards')rows.push(header);
    if(sourceIssue==='unterminated-final-record')rows.push(row('POURED','derived',{fills:[]}).slice(0,-1));
    return [header,...rows].join('\n');
  };
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    sys_FileManager:{getDocumentSource:async()=>documentSource()},
    pcb_PrimitiveComponent:{getAll:async()=>[]},
    pcb_PrimitivePour:{getAll:async()=>f.b.pours.map(p=>({getState_PrimitiveId:()=>p.id,
      rebuildCopperRegion:async()=>{rebuilds++;if(rebuildFailure)throw Error('rebuild failed');return {getState_PourFills:()=>[{}]};}}))},
    pcb_PrimitiveLine:{getAll:async()=>lines.map(line),delete:async ids=>{deleted.lines.push(...ids);lines=lines.filter(l=>!ids.includes(l.id));return true;},
      create:async(net,layerId,x1,y1,x2,y2,widthMil)=>{const l={id:'native-'+seq++,net,layerId,x1,y1,x2,y2,widthMil};lines.push(l);return line(l);}},
    pcb_PrimitiveVia:{getAll:async()=>vias.map(nativeVia),delete:async ids=>{deleted.vias.push(...ids);deletes++;
      if(!partialDelete||deletes>1)vias=vias.filter(v=>!ids.includes(v.id));return !(partialDelete&&deletes===1);},
      create:async(net,x,y,holeMil,diameterMil)=>{if(restoreFailure&&fault&&x===200&&y===100)return null;
        const v={id:'native-'+seq++,net,x,y,holeMil,diameterMil};vias.push(v);return nativeVia(v);}}};
  const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'replace_copper',localPlan:p,fault}},eda,fn=>{fn();return 0;});
  return {result,deleted,p,rebuilds,refreshed,doneCalls,before:f.b,after:{...f.b,lines,vias}};
}
function pourFixture(f) {
  const polygon=[20,20,'L',980,20,980,980,20,980,20,20];
  f.b.pours=[1,2].map(layerId=>({id:'pour-'+layerId,net:'RETURN',layerId,preserveSilos:false,fillMethod:'solid',polygon,fillCount:3}));
  f.options.nativePours=f.b.pours.map(p=>({id:p.id,body:{netName:p.net,layerId:p.layerId,complexPolygon:p.polygon,pourPriority:1}}));
}
test('existing pours require full native bindings and preserve definitions through a completed rebuild',()=>{
  const f=viaFixture();pourFixture(f);const p=viaPlan(f),after=viaAfter(f,p);
  after.pours=after.pours.map(x=>({...x,fillCount:7}));
  assert.equal(verifyLocal(f.b,after,p).ok,false);
  assert.equal(verifyLocal(f.b,after,p,{groundRebuilt:true}).ok,true);
  assert.equal(verifyOutcome(f.b,after,{action:'replace_copper'},{localPlan:p}).ok,false);
  assert.equal(verifyOutcome(f.b,after,{action:'replace_copper'},{localPlan:p,groundRebuilt:true}).ok,true);
  assert.equal(unaffectedObjectsMatch(f.b,after,{action:'replace_copper'},{localPlan:p}).valueOf(),false);
  assert.equal(unaffectedObjectsMatch(f.b,after,{action:'replace_copper'},{localPlan:p,groundRebuilt:true}),true);
  for(const mutate of [x=>x.pours[0].polygon[0]++,x=>x.pours[0].id='new-id',x=>x.pours[0].net='S',
    x=>x.pours[0].fillCount=0,x=>x.pours[0].fillMethod='grid',x=>x.components[0].pads[0].x++]) {
    const bad=structuredClone(after);mutate(bad);assert.equal(verifyLocal(f.b,bad,p,{groundRebuilt:true}).ok,false);
  }
  const raw={docs:[{docType:'PCB',recs:structuredClone(f.options.nativePours).map(p=>({type:'POUR',...p}))}]};
  assert.equal(verifyLocalNativePours(p,raw),true);
  raw.docs[0].recs[0].body.pourPriority++;assert.equal(verifyLocalNativePours(p,raw),false);
  for(const mutate of [x=>delete x.options.nativePours,x=>x.b.pours[0].fillCount=0,
    x=>x.b.pours[0].net='S',x=>x.b.pours.pop(),x=>x.b.solidFills=[{}]]) {
    const bad=viaFixture();pourFixture(bad);mutate(bad);assert.throws(()=>viaPlan(bad));
  }
});
test('native poured-board replacement and compensation both require successful rebuilding',async()=>{
  const done=await nativeLocal({poured:true});assert.equal(done.result.ok,true);assert.equal(done.result.groundRebuilt,true);assert.equal(done.rebuilds,2);
  assert.equal(verifyLocal(done.before,done.after,done.p,{groundRebuilt:done.result.groundRebuilt}).ok,true);
  const restored=await nativeLocal({poured:true,fault:{stage:'local-after-delete'}});
  assert.equal(restored.result.rolledBack,true);assert.equal(restored.result.groundRebuilt,true);
  assert.equal(verifyLocal(restored.before,restored.after,restored.p,{rollback:true,groundRebuilt:true}).ok,true);
  const failed=await nativeLocal({poured:true,rebuildFailure:true});
  assert.equal(failed.result.ok,false);assert.equal(failed.result.groundRebuilt,false);assert.ok(failed.result.rollbackError);
  assert.equal(verifyLocal(failed.before,failed.after,failed.p,{rollback:true,groundRebuilt:false}).ok,false);
});
test('native local replacement deletes only selected vias and preserves later independent objects',async()=>{
  const r=await nativeLocal();assert.equal(r.result.ok,true);assert.deepEqual(r.deleted.vias,['old-via']);
  assert.equal(verifyLocal(r.before,r.after,r.p).ok,true);
});

test('native local replacement compares exact standalone dimensions without writing during refresh',async()=>{
  const r=await nativeLocal({rounded:true,footprintVia:true});
  assert.equal(r.result.ok,true);assert.deepEqual(r.refreshed,['old-via']);assert.equal(r.doneCalls,0);
  assert.deepEqual(r.deleted.vias,['old-via']);assert.equal(verifyLocal(r.before,r.after,r.p).ok,true);
});

test('native source accepts a complete final JSON record without an optional trailing separator',async()=>{
  const r=await nativeLocal({rounded:true,sourceIssue:'unterminated-final-record'});
  assert.equal(r.result.ok,true);assert.equal(r.doneCalls,0);
  assert.equal(verifyLocal(r.before,r.after,r.p).ok,true);
});

test('native local replacement refuses invalid refresh or source inventory before deleting copper',async()=>{
  for(const refreshFailure of ['sync','missing','reject','identity','mode']){
    const r=await nativeLocal({rounded:true,refreshFailure});
    assert.equal(r.result.ok,false,refreshFailure);assert.deepEqual(r.deleted,{lines:[],vias:[]},refreshFailure);assert.equal(r.doneCalls,0);
  }
  for(const sourceIssue of ['unavailable','wrong-board','duplicate','absent-api','malformed','multiple-boards','missing-selected']){
    const r=await nativeLocal({sourceIssue});
    assert.equal(r.result.ok,false,sourceIssue);assert.deepEqual(r.deleted,{lines:[],vias:[]},sourceIssue);
  }
});

test('native compensation also refreshes only its owned residual vias',async()=>{
  const r=await nativeLocal({rounded:true,footprintVia:true,partialDelete:true});
  assert.equal(r.result.ok,false);assert.equal(r.result.rolledBack,true);assert.equal(r.doneCalls,0);
  assert.deepEqual(r.refreshed,['old-via','old-via']);
  assert.equal(verifyLocal(r.before,r.after,r.p,{rollback:true}).ok,true);
});
test('native partial deletions and creation faults compensate exact original line and via geometry',async()=>{
  for(const options of [{fault:{stage:'local-after-delete'}},{fault:{stage:'local-after-first-create'}},{partialDelete:true}]) {
    const r=await nativeLocal(options);assert.equal(r.result.ok,false);assert.equal(r.result.rolledBack,true);
    assert.equal(verifyLocal(r.before,r.after,r.p,{rollback:true}).ok,true);
    assert.ok(!r.deleted.vias.includes('kept-via'));assert.ok(!r.deleted.vias.includes('later-via'));
  }
});
test('native changed geometry or locks refuse before deletion; failed compensation stays unverified',async()=>{
  for(const options of [{drift:true},{locked:true}]) {const r=await nativeLocal(options);assert.equal(r.result.ok,false);assert.deepEqual(r.deleted,{lines:[],vias:[]});}
  const r=await nativeLocal({fault:{stage:'local-after-delete'},restoreFailure:true});
  assert.equal(r.result.rolledBack,undefined);assert.ok(r.result.rollbackError);assert.equal(verifyLocal(r.before,r.after,r.p,{rollback:true}).ok,false);
});
test('local planning rejects unknown ownership, mixed net IDs and incomplete selection',()=>{
  assert.throws(()=>plan(board(),parameters(),new Set()),/归属/);
  const locked=board();locked.lines[0].locked=true;assert.throws(()=>plan(locked),/锁定/);
  assert.throws(()=>plan(board(),{...parameters(),lineIds:['foreign']}),/完整选中/);
  const b=board();b.lines.push(line('branch',300,100,400,100));assert.throws(()=>plan(b),/完整选中/);
});
test('local planning rejects outside copper, oversize regions and destructive empty routes',()=>{
  assert.throws(()=>plan(board(),{...parameters(),x1:250}),/超出/);
  assert.throws(()=>plan(board(),{...parameters(),x1:10000}),/面积/);
  assert.throws(()=>plan(board(),{...parameters(),segments:[]}),/为空/);
  const P=parameters();P.segments[0].net='OTHER';assert.throws(()=>plan(board(),P),/指定信号网/);
});
test('local planning rejects disconnection, floating copper, inactive copper layers and narrow traces',()=>{
  assert.throws(()=>plan(board(),{...parameters(),segments:parameters().segments.slice(0,2)}),/连通/);
  const P=parameters();P.segments.push({...line(undefined,400,100,450,100)});P.x1=470;
  delete P.segments.at(-1).id;assert.throws(()=>plan(board(),P),/悬空/);
  const inner=parameters();inner.segments[0].layerId=15;assert.throws(()=>plan(board(),inner),/检查/);
  const narrow=parameters();narrow.segments[0].widthMil=5;assert.throws(()=>plan(board(),narrow),/检查/);
});
test('local replacement never opens on ground, existing pours or existing copper FILL',()=>{
  assert.throws(()=>plan(board(),{...parameters(),net:'RETURN'}),/信号网/);
  assert.throws(()=>plan({...board(),pours:[{}]}),/POUR/);
  assert.throws(()=>plan({...board(),solidFills:[{}]}),/FILL/);
});
test('replacement verifies exact net copper and every protected object; same counts cannot substitute',()=>{
  const b=board(),p=plan(b),after={...b,lines:p.segments.map((l,i)=>({...l,id:'new'+i}))};
  assert.equal(verifyLocal(b,after,p).ok,true);
  after.lines[0].widthMil=11;assert.equal(verifyLocal(b,after,p).ok,false);
  after.lines[0].widthMil=10;after.vias=[{id:'unexpected'}];assert.equal(verifyLocal(b,after,p).ok,false);
});
test('compensation accepts remapped IDs only when original geometry and other objects are fully restored',()=>{
  const b=board(),p=plan(b),after=structuredClone(b);after.lines[0].id='restored';
  assert.equal(verifyLocal(b,after,p,{rollback:true}).ok,true);
  after.lines[0].x2++;assert.equal(verifyLocal(b,after,p,{rollback:true}).ok,false);
});
test('ownership needs a new-ID before image; verified rollback remaps are retained',()=>{
  const image={lines:[{id:'preexisting'}]};
  const ops=[{kind:'prepare',operationId:'op-a',requestHash:'h',beforeEvidence:'before',beforePhysicalHash:physicalHash(image)},
    {kind:'commit',operationId:'op-a',requestHash:'h',diff:{createdLineIds:['new','preexisting']}},
    {kind:'rollback',verified:true,removedLineIds:['new'],restoredLineIds:['restored']}];
  assert.deepEqual([...ownedLineIds(ops,()=>({board:image}))],['restored']);
  assert.equal(ownedLineIds(ops.slice(0,2),()=>null).size,0);
});
