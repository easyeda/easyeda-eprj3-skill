import test from 'node:test';
import assert from 'node:assert/strict';
import { coveredLine, verifyCopperDelta, deletionRestoresBefore } from '../../02-pcb-generator/assets/runtime/interactive/copper-proof.mjs';
import {verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
const line=(id,x1,x2,net='S')=>({id,net,layerId:1,x1,y1:0,x2,y2:0,widthMil:10});
const board=lines=>({components:[],lines,vias:[],pours:[]});
const req={action:'create_segment',parameters:{net:'S',layerId:1,x1:100,y1:0,x2:200,y2:0,widthMil:10}};
test('incremental collinear merge preserves the entire original line and marks simple deletion unsafe',()=>{
  const before=board([line('old',0,100)]),after=board([line('merged',0,200)]),p=verifyCopperDelta(before,after,req);
  assert.equal(p.ok,true);assert.equal(p.undoSafe,false);assert.equal(p.mergedExistingCopper,true);
  assert.equal(deletionRestoresBefore(before,after,{lineIds:['merged']}),false);
});
test('request coverage cannot justify unexplained longer copper, a gap or a thinner trace',()=>{
  assert.equal(verifyCopperDelta(board([]),board([line('extra',0,200)]),req).ok,false);
  assert.equal(coveredLine(line('target',0,200),[line('a',0,100),line('b',100.001,200)]),false);
  const a=board([line('new',100,200)]);a.lines[0].widthMil=9.8;assert.equal(verifyCopperDelta(board([]),a,req).ok,false);
});
test('native ID reuse, unrelated copper and via drill mutations do not become safe undo',()=>{
  const before=board([line('same',0,100)]),after=board([line('same',0,200)]);
  assert.equal(verifyCopperDelta(before,after,req).undoSafe,false);
  after.lines.push(line('foreign',0,50,'OTHER'));assert.equal(verifyCopperDelta(before,after,req).ok,false);
  const b=board([]);b.vias=[{id:'v',net:'OTHER',x:1,y:1,diameterMil:24,holeMil:12}];
  const a={...b,lines:[line('new',100,200)],vias:[{...b.vias[0],holeMil:10}]};assert.equal(verifyCopperDelta(b,a,req).ok,false);
});
test('ordinary new-ID segment deletion exactly restores the before image',()=>{
  const before=board([]),after=board([line('new',100,200)]);
  assert.equal(verifyCopperDelta(before,after,req).undoSafe,true);
  assert.equal(deletionRestoresBefore(before,after,{lineIds:['new']}),true);
});

test('new via dimensions reuse the existing 0.05mil routing comparison without claiming quantization',()=>{
  const request={action:'create_via',parameters:{net:'S',x:100,y:200,diameterMil:24.0158,holeMil:12.0078}};
  const after=board([]);after.vias=[{id:'native-via',net:'S',x:100,y:200,diameterMil:24,holeMil:12}];
  const proof=verifyCopperDelta(board([]),after,request);
  assert.equal(proof.viaMatch.dimensionToleranceMil,.05);assert.equal(proof.ok,true);assert.deepEqual(proof.viaMatch.matchedIds,['native-via']);
  assert.equal(proof.viaMatch.coordinateToleranceMil,.0002);
  assert.match(proof.viaMatch.toleranceSource,/not a quantization/);
  assert.equal(proof.viaMatch.matches[0].actual.diameterMil,24);
  assert.equal(proof.viaMatch.matches[0].requested.diameterMil,24.0158);
  assert.ok(Math.abs(proof.viaMatch.matches[0].delta.diameterMil+.0158)<1e-10);
});

test('via proof rejects an unrelated extra new via and preserves existing records exactly',()=>{
  const request={action:'connect_path',parameters:{net:'S',widthMil:10,segments:[],vias:[
    {net:'S',x:100,y:200,diameterMil:24.0158,holeMil:12.0078}
  ]}};
  const before=board([]);before.vias=[{id:'old',net:'OTHER',x:1,y:1,diameterMil:24,holeMil:12}];
  const after=board([]);after.vias=[before.vias[0],
    {id:'new-good',net:'S',x:100,y:200,diameterMil:24,holeMil:12},
    {id:'new-extra',net:'S',x:300,y:400,diameterMil:24,holeMil:12}];
  assert.equal(verifyCopperDelta(before,after,request).ok,false);
  const mutated=board([]);mutated.vias=[{...before.vias[0],holeMil:12.01},{id:'new-good',net:'S',x:100,y:200,diameterMil:24,holeMil:12}];
  assert.equal(verifyCopperDelta(before,mutated,request).ok,false);
});

test('multiple requested vias require distinct native IDs',()=>{
  const request={action:'connect_path',parameters:{net:'S',widthMil:10,segments:[],vias:[
    {net:'S',x:100,y:200,diameterMil:24.0158,holeMil:12.0078},
    {net:'S',x:100,y:200,diameterMil:24.0158,holeMil:12.0078}
  ]}};
  const after=board([]);after.vias=[{id:'only',net:'S',x:100,y:200,diameterMil:24,holeMil:12}];
  assert.equal(verifyCopperDelta(board([]),after,request).ok,false);
  after.vias.push({id:'second',net:'S',x:100,y:200,diameterMil:24,holeMil:12});
  assert.equal(verifyCopperDelta(board([]),after,request).ok,false);
  request.parameters.vias[1].x=300;after.vias[1].x=300;
  const proof=verifyCopperDelta(board([]),after,request);assert.equal(proof.ok,true);assert.equal(new Set(proof.viaMatch.matchedIds).size,2);
  after.vias[1].id='only';assert.equal(verifyCopperDelta(board([]),after,request).ok,false);
});

test('new via comparison keeps exact position and rejects dimensions beyond the existing bound or malformed geometry',()=>{
  const request={action:'create_via',parameters:{net:'S',x:100,y:200,diameterMil:24.0158,holeMil:12.0078}};
  const via={id:'new',net:'S',x:100,y:200,diameterMil:24,holeMil:12};
  const verify=patch=>verifyCopperDelta(board([]),{...board([]),vias:[{...via,...patch}]},request).ok;
  assert.equal(verify({x:100.001}),false);assert.equal(verify({y:200.001}),false);
  assert.equal(verify({diameterMil:request.parameters.diameterMil-.049999}),true);
  assert.equal(verify({diameterMil:request.parameters.diameterMil-.050001}),false);
  assert.equal(verify({holeMil:request.parameters.holeMil+.049999}),true);
  assert.equal(verify({holeMil:request.parameters.holeMil+.050001}),false);
  assert.equal(verify({net:'OTHER'}),false);assert.equal(verify({id:null}),false);assert.equal(verify({id:''}),false);
  assert.equal(verify({diameterMil:NaN}),false);assert.equal(verify({holeMil:NaN}),false);
});

test('existing via ID reuse, missing or duplicate prior IDs and any tiny old mutation remain rejected',()=>{
  const old={id:'old',net:'S',x:100,y:200,diameterMil:24,holeMil:12};
  const before={...board([]),vias:[old]},request={action:'create_via',parameters:{net:'S',x:300,y:400,diameterMil:24.0158,holeMil:12.0078}};
  const added={id:'new',net:'S',x:300,y:400,diameterMil:24,holeMil:12};
  assert.equal(verifyCopperDelta(before,{...board([]),vias:[old,added]},request).ok,true);
  assert.equal(verifyCopperDelta(before,{...board([]),vias:[{...old,holeMil:12.000001},added]},request).ok,false);
  assert.equal(verifyCopperDelta(before,{...board([]),vias:[old,{...added,id:'old'}]},request).ok,false);
  assert.equal(verifyCopperDelta(before,{...board([]),vias:[added]},request).ok,false);
  assert.equal(verifyCopperDelta({...board([]),vias:[old,old]},{...board([]),vias:[old,added]},request).ok,false);
  assert.equal(verifyCopperDelta(before,{...board([]),vias:[old,old]}, {action:'create_segment',parameters:{net:'S',layerId:1,x1:0,y1:0,x2:100,y2:0,widthMil:10}}).viaProof,false);
});
test('post-undo proof rejects unrelated changes even when every created ID was removed',()=>{
  const before=board([]),after=board([]);before.components=[{ref:'R1',x:10,y:20}];after.components=[{ref:'R1',x:11,y:20}];
  assert.equal(deletionRestoresBefore(before,after,{}),false);
  assert.equal(deletionRestoresBefore(before,structuredClone(before),{}),true);
});

test('real R4 case: native parallel snap by 2.1 mil is uncertain even if it connects pads',()=>{
  // Live evidence: interactive-mainline-20261028a/20-S2-R4-exit.log and failure-cold.json.
  const old={id:'old-C2-exit',net:'$1N2',layerId:1,x1:303.8,y1:-229.8,x2:303.8,y2:-262.8,widthMil:10};
  const requested={net:'$1N2',layerId:1,x1:301.7,y1:-307.5,x2:301.7,y2:-262.8,widthMil:10,anchorMode:'start',unit:'mil'};
  const snapped={...old,id:'native-merged',y1:-307.5,y2:-229.8};
  const before=board([old]),after=board([snapped]),r={action:'create_segment',parameters:requested};
  const proof=verifyCopperDelta(before,after,r);
  assert.equal(proof.preserved,true);assert.equal(proof.requestedPresent,false);assert.equal(proof.ok,false);
  assert.equal(proof.undoSafe,false);assert.equal(verifyOutcome(before,after,r,{removedLineIds:[old.id]},{}).ok,false);
  assert.equal(deletionRestoresBefore(before,after,{lineIds:[snapped.id]}),false);
});

test('native split at a same-net crossing is accepted only while the union still covers the request and every old line',()=>{
  // Live evidence: interactive-stm32f407-route-20261030h op-52135224ae7927cc04721a36 (PE4). A new horizontal line crossed an
  // existing diagonal of the same net; EDA split both lines at the crossing point, so no single line covered the request.
  const diag=(id,x1,y1,x2,y2,w=10)=>({id,net:'S',layerId:1,x1,y1,x2,y2,widthMil:w});
  const reqLong={action:'create_segment',parameters:{net:'S',layerId:1,x1:0,y1:0,x2:200,y2:0,widthMil:10}};
  const before=board([diag('old',50,-50,150,50)]);
  const split=[line('a',0,100),line('b',100,200),diag('c',50,-50,100,0),diag('d',100,0,150,50)];
  const ok=verifyOutcome(before,board(split),reqLong,{removedLineIds:['old']},{});
  assert.equal(ok.ok,true);assert.equal(ok.diff.splitByNative,true);
  assert.equal(ok.diff.mergedExistingCopper,true);assert.equal(ok.diff.undoSafe,false);
  // A gap in the request, a thinner half, or a lost piece of the old diagonal must still be uncertain.
  const gap=board([line('a',0,100),line('b',100.5,200),split[2],split[3]]);
  assert.equal(verifyOutcome(before,gap,reqLong,{removedLineIds:['old']},{}).ok,false);
  const thin=board([line('a',0,100),{...line('b',100,200),widthMil:9.8},split[2],split[3]]);
  assert.equal(verifyOutcome(before,thin,reqLong,{removedLineIds:['old']},{}).ok,false);
  const lost=verifyOutcome(before,board([split[0],split[1],split[3]]),reqLong,{removedLineIds:['old']},{});
  assert.equal(lost.ok,false);assert.equal(lost.reconcile,true);
  // The split is not reported for an exact, unsplit write.
  const exact=verifyOutcome(board([]),board([line('new',100,200)]),req,{},{});
  assert.equal(exact.ok,true);assert.notEqual(exact.diff.splitByNative,true);
});

test('connect_path accepts a natively split segment under the same union proof and still rejects a gap',()=>{
  const diag={id:'old',net:'S',layerId:1,x1:50,y1:-50,x2:150,y2:50,widthMil:10};
  const path={action:'connect_path',parameters:{net:'S',widthMil:10,unit:'mil',vias:[],
    segments:[{net:'S',layerId:1,x1:0,y1:0,x2:200,y2:0,widthMil:10}]}};
  const mk=(bStart)=>board([line('a',0,100),line('b',bStart,200),{...diag,id:'c',x2:100,y2:0},{...diag,id:'d',x1:100,y1:0}]);
  const good=verifyOutcome(board([diag]),mk(100),path,{removedLineIds:['old']},{});
  assert.equal(good.ok,true);assert.equal(good.diff.mergedByNative,true);
  assert.equal(verifyOutcome(board([diag]),mk(100.5),path,{removedLineIds:['old']},{}).ok,false);
});

test('a native split is never inferred when no new line object appeared',()=>{
  const lines=[line('a',0,100),line('b',100,200)];
  const r=verifyOutcome(board(lines),board(structuredClone(lines)),
    {action:'create_segment',parameters:{net:'S',layerId:1,x1:0,y1:0,x2:200,y2:0,widthMil:10}},{},{});
  assert.equal(r.ok,false);assert.equal(r.reconcile,true);
});
