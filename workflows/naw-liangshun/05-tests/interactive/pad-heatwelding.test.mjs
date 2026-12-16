import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {ACTION_SCHEMA,validateActionRequest} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {physicalHash,geometryHash,padHeatWeldingHash,bindPadHeatWelding,verifyPadHeatWelding,padHeatWeldingUnchanged}
  from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {verifyOutcome,classifyWriteOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {unaffectedObjectsMatch} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';

const clone=structuredClone;
const config={connectionMethod:'Direct-connected'};
function fixture({pours=false}={}){
  const thermal=id=>({id:'c'+id,parentId:'c',ref:'U1',padNumber:id,net:'RETURN',x:Number(id)*20,y:50,layerId:1,rotationDeg:0,
    pad:['RECT',10,10,0],hole:null,holeOffsetX:0,holeOffsetY:0,holeRotation:0,metallization:true,specialPad:[],padType:'NORMAL',
    mask:null,locked:false,heatWelding:null,failures:{}});
  const snapshot=[thermal('1'),thermal('2')],board={project:{pcbUuid:'pcb'},copperLayers:2,outline:{path:[0,0,'L',100,0,100,100,0,100,0,0]},
    components:[{componentId:'c',ref:'U1',x:0,y:0,rotationDeg:0,layerId:1,locked:false,pads:snapshot.map(s=>({
      padNumber:s.padNumber,net:s.net,x:s.x,y:s.y,layerId:s.layerId,nativePadShape:s.pad,nativeMechanical:{fields:{primitiveId:s.id}},
    }))}],lines:[{id:'line',net:'DATA',layerId:1,x1:1,y1:1,x2:10,y2:1,widthMil:8}],vias:[],
    pours:pours?[{id:'pour',net:'RETURN',layerId:1,fillCount:1}]:[],readIntegrity:{complete:true},
    padHeatWelding:{schema:'pcb-pad-heatwelding/v1',complete:true,pads:snapshot}};
  const raw={ok:true,invalid:[],docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[{type:'COMPONENT',id:'c',body:{attrs:{Designator:'U1',Footprint:'fp'},x:0,y:0}}]},
    {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:snapshot.map(s=>({type:'PAD',id:s.padNumber,body:{num:s.padNumber,defaultPad:{width:10,height:10},
      connectMode:null,spokeSpace:null,spokeWidth:null,spokeAngle:null}}))}]};
  const request={schema:ACTION_SCHEMA,taskId:'test',attemptId:'attempt-test',operationId:'op-heat',observedRevision:1,action:'modify_pad_heatwelding',
    parameters:{net:'RETURN',padIds:['c1'],heatWelding:clone(config),unit:'mil',expectedPadHeatWeldingHash:padHeatWeldingHash(board)}};
  const binding=bindPadHeatWelding(board,request,raw),after=clone(board),sourceAfter=clone(raw);
  after.padHeatWelding.pads[0].heatWelding=clone(config);
  sourceAfter.docs[1].recs[0].body.connectMode='Direct-connected';
  const act={heatBinding:binding,heatSourceAfter:sourceAfter,groundRebuilt:true,heatSaved:true};
  return {board,raw,request,binding,after,sourceAfter,act};
}

test('thermal protocol bounds every parameter before dispatch and supports exact null reset',()=>{
  const {request}=fixture();assert.doesNotThrow(()=>validateActionRequest(request));
  assert.doesNotThrow(()=>validateActionRequest({...request,parameters:{...request.parameters,heatWelding:null}}));
  for(const parameters of [
    {padIds:[]},{padIds:[{}]},{padIds:['c1','c1']},{padIds:Array.from({length:17},(_,i)=>String(i))},
    {expectedPadHeatWeldingHash:'old'},{unit:'mm'},{heatWelding:{}},{heatWelding:{connectionMethod:'bogus'}},
    {heatWelding:{connectionMethod:'Direct-connected',divergenceSpacing:10}},
    {heatWelding:{connectionMethod:'Divergent',divergenceSpacing:10,divergenceLineWidth:0,divergenceAngle:45}},
    {heatWelding:{connectionMethod:'Divergent',divergenceSpacing:401,divergenceLineWidth:8,divergenceAngle:45}},
    {heatWelding:{connectionMethod:'Divergent',divergenceSpacing:10,divergenceLineWidth:8,divergenceAngle:361}},
  ])assert.throws(()=>validateActionRequest({...request,parameters:{...request.parameters,...parameters}}));
});

test('separate exact thermal hash preserves historical geometry and physical hashes',()=>{
  const {board,after}=fixture();
  assert.equal(physicalHash(board),physicalHash(after));assert.equal(geometryHash(board),geometryHash(after));
  assert.notEqual(padHeatWeldingHash(board),padHeatWeldingHash(after));
  const legacy=clone(board);delete legacy.padHeatWelding;
  assert.equal(physicalHash(legacy),physicalHash(board));assert.equal(padHeatWeldingHash(legacy),null);
  const incomplete=clone(after);incomplete.padHeatWelding.complete=false;assert.equal(padHeatWeldingHash(incomplete),null);
});

test('binding rejects stale state, wrong parent, locks, wrong net and shared-footprint side effects',()=>{
  for(const change of [
    f=>{f.request.parameters.expectedPadHeatWeldingHash='a'.repeat(64);},
    f=>{f.board.padHeatWelding.pads[0].parentId='foreign';},
    f=>{f.board.components[0].locked=true;},
    f=>{f.board.padHeatWelding.pads[0].locked=true;},
    f=>{f.request.parameters.net='OTHER';},
    f=>{f.raw.docs[0].recs.push({type:'COMPONENT',id:'d',body:{attrs:{Designator:'U2',Footprint:'fp'}}});},
  ]){const f=fixture();change(f);if(f.request.parameters.expectedPadHeatWeldingHash!=='a'.repeat(64))
      f.request.parameters.expectedPadHeatWeldingHash=padHeatWeldingHash(f.board);
    assert.throws(()=>bindPadHeatWelding(f.board,f.request,f.raw));}
});

test('authoritative readback protects every pad, existing copper and saved source',()=>{
  const f=fixture();assert.equal(verifyOutcome(f.board,f.after,f.request,f.act,{}).ok,true);
  for(const change of [
    f=>{f.after=clone(f.board);},
    f=>{f.after.lines=[];},
    f=>{f.after.components[0].pads[1].x+=.01;},
    f=>{f.after.padHeatWelding.pads[0].pad=['RECT',20,20];},
    f=>{f.after.padHeatWelding.pads[1].heatWelding={connectionMethod:'Non-connected'};},
    f=>{f.sourceAfter.docs[1].recs[0].body.defaultPad.width=20;},
    f=>{f.sourceAfter.docs[1].recs[1].body.connectMode='Non-connected';},
    f=>{f.sourceAfter=clone(f.raw);f.act.heatSourceAfter=f.sourceAfter;},
    f=>{f.act.heatSaved=false;},
    f=>{f.act.heatBinding=null;},
    f=>{f.act.heatBinding.targets[0].x+=1;},
  ]){const a=fixture();change(a);assert.equal(verifyOutcome(a.board,a.after,a.request,a.act,{}).ok,false);}
});

test('native pours must rebuild; source-level thermal reset is a separately bound exact edit',()=>{
  const f=fixture({pours:true});
  assert.equal(verifyPadHeatWelding(f.board,f.after,f.request,f.binding,{sourceAfter:f.sourceAfter,groundRebuilt:false,saved:true}).ok,false);
  assert.equal(verifyOutcome(f.board,f.after,f.request,f.act,{}).ok,true);
  const request={...f.request,parameters:{...f.request.parameters,expectedPadHeatWeldingHash:padHeatWeldingHash(f.after),heatWelding:null}};
  const binding=bindPadHeatWelding(f.after,request,f.sourceAfter);
  assert.equal(verifyPadHeatWelding(f.after,f.board,request,binding,{sourceAfter:f.raw,groundRebuilt:true,saved:true}).ok,true);
});

test('saved target modes and thermal dimensions must match the requested values exactly',()=>{
  for(const mode of ['Non-connected','Divergent',null,undefined]){
    const f=fixture();f.sourceAfter.docs[1].recs[0].body.connectMode=mode;
    assert.equal(verifyOutcome(f.board,f.after,f.request,f.act,{}).ok,false);
  }
  const f=fixture();f.sourceAfter.docs[1].recs[0].body.spokeSpace=12;
  assert.equal(verifyOutcome(f.board,f.after,f.request,f.act,{}).ok,false);
  const reset=fixture(),request={...reset.request,parameters:{...reset.request.parameters,
    expectedPadHeatWeldingHash:padHeatWeldingHash(reset.after),heatWelding:null}};
  const binding=bindPadHeatWelding(reset.after,request,reset.sourceAfter);
  reset.raw.docs[1].recs[0].body.connectMode='Non-connected';
  assert.equal(verifyPadHeatWelding(reset.after,reset.board,request,binding,{sourceAfter:reset.raw,groundRebuilt:true,saved:true}).ok,false);
});

test('recovery never treats unobserved heat as NOT_EXECUTED or trusts report-only thermal changes',()=>{
  const f=fixture(),prepare={beforePhysicalHash:physicalHash(f.board),beforePadHeatWeldingHash:padHeatWeldingHash(f.board)};
  assert.equal(classifyWriteOutcome({},f.after,f.request).verdict,'UNKNOWN');
  assert.deepEqual(classifyWriteOutcome(prepare,f.after,f.request),{changed:true,verdict:'UNKNOWN'});
  assert.equal(classifyWriteOutcome(prepare,f.board,f.request).verdict,'NOT_EXECUTED');
  assert.equal(padHeatWeldingUnchanged(f.board,f.after,f.binding,f.sourceAfter),false);
  assert.equal(padHeatWeldingUnchanged(f.board,f.board,f.binding,f.raw),true);
  assert.equal(unaffectedObjectsMatch(f.board,f.after,f.request,f.act),true);
  assert.equal(unaffectedObjectsMatch(f.board,f.after,f.request,{}),false);
  const oldReport={beforePads:[{}],afterPads:[{heatWelding:config}]};
  assert.equal(verifyOutcome(f.board,f.after,f.request,oldReport,{}).ok,false);
});

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const executeNative=new AsyncFunction('__CLI__','eda','setTimeout',fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-act.js',import.meta.url),'utf8'));
async function renderer({failure,heatWelding=config,two=false}={}){
  const f=fixture({pours:true});f.request.parameters.heatWelding=clone(heatWelding);
  if(two)f.request.parameters.padIds=['c1','c2'];
  f.binding=bindPadHeatWelding(f.board,f.request,f.raw);
  const state=new Map(f.board.padHeatWelding.pads.map(p=>[p.id,clone(p)])),calls=[],receipts=[];
  const getters={id:'PrimitiveId',parentId:'ParentComponentPrimitiveId',padNumber:'PadNumber',net:'Net',x:'X',y:'Y',layerId:'Layer',rotationDeg:'Rotation',
    pad:'Pad',hole:'Hole',holeOffsetX:'HoleOffsetX',holeOffsetY:'HoleOffsetY',holeRotation:'HoleRotation',metallization:'Metallization',specialPad:'SpecialPad',
    padType:'PadType',mask:'SolderMaskAndPasteMaskExpansion',locked:'PrimitiveLock',heatWelding:'HeatWelding'};
  const pad=id=>Object.fromEntries(Object.entries(getters).map(([field,name])=>['getState_'+name,()=>clone(state.get(id)[field])]));
  const component={getState_PrimitiveId:()=> 'c',getState_Designator:()=> 'U1',getState_PrimitiveLock:()=>failure!=='parent-lock'};
  component.getState_PrimitiveLock=()=>failure==='parent-lock';
  if(failure==='pad-geometry')state.get('c1').pad=['RECT',30,30];
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveComponent:{getAll:async()=>[component],getAllPinsByPrimitiveId:async()=>failure==='owner-mismatch'?[]:[...state.keys()].map(pad)},pcb_PrimitiveLine:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},
    pcb_PrimitivePad:{get:async id=>pad(id),modify:async(id,patch)=>{calls.push(['modify',id]);if(failure==='second-pad'&&id==='c2')return undefined;
      state.get(id).heatWelding=failure==='ignored-heat'?{}:clone(patch.heatWelding);
      if(failure==='post-geometry')state.get(id).pad=['RECT',30,30];
      return pad(id);}},
    pcb_PrimitivePour:{getAll:async()=>[{rebuildCopperRegion:async(...args)=>{calls.push(['rebuild',args.length]);return failure==='rebuild'?null:{getState_PourFills:()=>[{}]};},getCopperRegion:async()=>null}]},
    pcb_Document:{save:async()=>{calls.push(['save']);return failure!=='save';}},
    sys_FileSystem:{saveFileToFileSystem:async(path,blob)=>{receipts.push(JSON.parse(await blob.text()));return true;}}};
  const result=await executeNative({args:{action:f.request.action,parameters:f.request.parameters,heatBinding:f.binding,
    execution:{taskId:'t',dispatchId:'d',requestHash:'h',finishedPath:'receipt'}}},eda,fn=>{fn();return 0;});
  return {result,calls,receipts,state};
}

test('native execution guards complete target geometry and parent locks before any mutation',async()=>{
  for(const failure of ['parent-lock','pad-geometry','owner-mismatch']){
    const r=await renderer({failure});assert.equal(r.result.ok,false);assert.equal(r.calls.length,0);assert.equal(r.receipts[0].heatSaved,false);
  }
});
test('native heat execution saves only after successful pour rebuild and returns a bound completion receipt',async()=>{
  const r=await renderer();assert.equal(r.result.ok,true);assert.deepEqual(r.calls,[['modify','c1'],['rebuild',0],['save']]);
  assert.equal(r.receipts[0].heatSaved,true);assert.equal(r.receipts[0].heatBindingHash,r.result.heatBindingHash);
  assert.equal(r.receipts[0].groundRebuilt,true);
  const reset=await renderer({heatWelding:null});assert.equal(reset.result.ok,true);
});
test('partial second-pad, failed rebuild and failed save retain failure evidence without automatic replay',async()=>{
  for(const failure of ['second-pad','rebuild','save']){
    const r=await renderer({failure,two:failure==='second-pad'});assert.equal(r.result.ok,false);assert.equal(r.receipts[0].heatSaved,false);
    assert.equal(r.calls.filter(c=>c[0]==='modify'&&c[1]==='c1').length,1);
    if(failure!=='save')assert.equal(r.calls.some(c=>c[0]==='save'),false);
  }
});
test('ignored thermal edits and changed pad geometry stop before another pad, pour rebuild or save',async()=>{
  for(const failure of ['ignored-heat','post-geometry']){
    const r=await renderer({failure,two:true});
    assert.equal(r.result.ok,false);
    assert.match(r.result.error,/Immediate pad thermal or geometry readback mismatch/);
    assert.deepEqual(r.calls,[['modify','c1']]);
    assert.equal(r.receipts[0].heatSaved,false);
    assert.equal(r.result.immediatePads.length,1);
    assert.equal(r.state.get('c2').heatWelding,null);
  }
});
