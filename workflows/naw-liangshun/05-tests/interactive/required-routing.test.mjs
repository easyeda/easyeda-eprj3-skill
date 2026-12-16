import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {bindRequiredRoutingRules,verifyRequiredRoutingRequest} from '../../02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {buildRules,checkSegment,checkVia,targetWidth} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {pathCandidates,validateCustomPath} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {buildLocalPlan,loadLocalPlan} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {recoveryVerificationRules} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import {executeAction,verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {ensureTaskDirs,taskDirs,writeState,writeJson,appendOperation,physicalHash,geometryHash,readState,readOperations} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {initialWorkflow,layoutFingerprint,approveReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {buildRequiredPcbPolicy,verifyPowerTargetWidth} from '../../02-pcb-generator/assets/runtime/scripts/pcb-required-quality.mjs';
import {adoptedSignalNeckRevision} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';

const netNames=['3V3','5V','GND','DATA'];
const circuit=(pcb={})=>({name:'required-routing-fixture',components:[{ref:'A'},{ref:'B'}],
  nets:netNames.map((name,i)=>({name,pins:['A.'+(i+1),'B.'+(i+1)]})),pcb:{layers:2,...pcb}});
const board=()=>({copperLayers:2,readIntegrity:{complete:true},
  outline:{path:[0,0,'L',1000,0,1000,1600,0,1600,0,0],bbox:{x0:0,y0:0,x1:1000,y1:1600}},
  components:['A','B'].map((ref,i)=>({componentId:ref,ref,x:100+500*i,y:650,rotationDeg:0,layerId:1,
    pads:netNames.map((net,j)=>({padNumber:String(j+1),net,x:100+500*i,y:200+300*j,
      w:20,h:20,hw:10,hh:10,rotationDeg:0,layerId:1,through:false}))})),lines:[],vias:[],pours:[],solidFills:[]});
const bind=(b=board(),c=circuit())=>bindRequiredRoutingRules(b,buildRules({pcb:c.pcb}),c);
const segment=(changes={})=>({net:'3V3',layerId:1,x1:100,y1:200,x2:600,y2:200,widthMil:20,...changes});
const request=(action,parameters)=>({action,parameters});
const widthCheck=result=>result.checks.find(check=>check.rule==='TRACE_WIDTH');
const exception=(changes={})=>({pad:'A.1',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,
  reason:'Fixture pad escape',...changes});
test('source-bound signal neck preserves role and agrees in admission and final width audit',()=>{
 const b=board(),source=circuit({signalWidthMil:10}),neck={pad:'A.4',layer:1,minWidthMil:6,maxDistanceMil:40,maxLengthMil:40,reason:'Low current source-pin escape'};
 const request={signalNeckExceptions:[{net:'DATA',exceptions:[neck]}],electricalEvidence:[{net:'DATA',pins:['A.4','B.4'],maxCurrentA:.003,
  currentCapacity:'NOT_VERIFIED',basis:'Independent source pins show a high impedance sensing signal; only a finite pad escape is declared.'}]};
 const next=adoptedSignalNeckRevision({pcb:source.pcb},source,request),c={...source,pcb:next.pcb};
 assert.equal(buildRequiredPcbPolicy(c).roles.DATA.role,'signal');assert.equal(buildRequiredPcbPolicy(c).routeWidths.DATA,10);
 const rules=bind(b,c),s={net:'DATA',layerId:1,x1:100,y1:1100,x2:130,y2:1100,widthMil:6};
 assert.equal(widthCheck(checkSegment(b,s,rules,{anchor:'start'})).status,'PASS');
 const data={pads:b.components.flatMap(c=>c.pads.map(p=>({...p,ref:c.ref,num:p.padNumber,layer:p.layerId}))),lines:[{...s,id:'neck-41',w:6,layer:1}]};
 assert.equal(verifyPowerTargetWidth(data,{name:'DATA',widthMil:10,neckExceptions:[neck]}).status,'PASS');
 const narrow={...s,x1:140,x2:170};
 assert.equal(widthCheck(checkSegment(b,narrow,rules,{anchor:'none'})).status,'FAIL');
 assert.equal(verifyPowerTargetWidth({...data,lines:[{...narrow,id:'outside-73',w:6,layer:1}]},{name:'DATA',widthMil:10,neckExceptions:[neck]}).status,'FAIL');
 for(const mutate of [r=>r.signalNeckExceptions[0].net='GND',r=>r.signalNeckExceptions[0].exceptions[0].pad='A.2',
  r=>r.signalNeckExceptions[0].exceptions[0].minWidthMil=1,r=>r.electricalEvidence[0].pins=['A.4'],r=>r.electricalEvidence[0].currentCapacity='PASS']){
  const changed=structuredClone(request);mutate(changed);assert.throws(()=>adoptedSignalNeckRevision({pcb:source.pcb},source,changed));
 }
 assert.throws(()=>adoptedSignalNeckRevision(next,source,request));
});

test('pure defaults remain available while source-bound power and ground match final policy',()=>{
  const plain=buildRules({pcb:{boardProfile:'general'}});
  assert.equal(targetWidth('3V3',plain).widthMil,8);
  assert.equal(plain.groundNets.size,0);
  const b=board(),c=circuit(),snapshots=structuredClone({b,c,plain});
  const rules=bindRequiredRoutingRules(b,plain,c);
  assert.equal(targetWidth('3V3',rules).widthMil,20);
  assert.equal(targetWidth('5V',rules).widthMil,20);
  assert.equal(targetWidth('DATA',rules).widthMil,8);
  assert.deepEqual([...rules.groundNets],['GND']);
  assert.equal(rules.gndByPour,true);
  assert.deepEqual({b,c,plain},snapshots);
});

test('power suggestions, custom paths, and direct segments use the same required target',()=>{
  const b=board(),rules=bind(b),result=pathCandidates(b,{net:'3V3',from:{ref:'A',padNumber:'1'},to:{ref:'B',padNumber:'1'}},rules);
  assert.equal(result.ok,true);
  assert.ok(result.candidates.length>0);
  assert.ok(result.candidates.every(candidate=>candidate.segments.every(line=>line.widthMil>=20)));
  const narrow=segment({widthMil:8});
  assert.equal(checkSegment(b,narrow,rules).ok,false);
  assert.equal(widthCheck(checkSegment(b,narrow,rules)).status,'FAIL');
  assert.equal(validateCustomPath(b,{net:'3V3',segments:[narrow],widthMil:8},rules).ok,false);
  assert.equal(validateCustomPath(b,{net:'3V3',segments:[segment()],widthMil:20},rules).ok,true);
});

test('explicit widths may widen a role but cannot lower it or bypass physical rules',()=>{
  assert.equal(targetWidth('3V3',bind(board(),circuit({netWidths:{'3V3':30,DATA:12}}))).widthMil,30);
  assert.equal(targetWidth('3V3',bind(board(),circuit({powerNets:[{name:'3V3',widthMil:24}]}))).widthMil,24);
  for(const pcb of [{netWidths:{'3V3':8}},{netWidths:{UNKNOWN:12}},{signalWidthMil:'8'},
    {powerNets:[{name:'3V3',widthMil:0}]},{powerNets:[{name:'3V3',widthMil:NaN}]},
    {netRoles:{UNKNOWN:'power'}},{netRoles:{DATA:'unknown'}},{groundNets:['GND','DATA']}])
    assert.throws(()=>bind(board(),circuit(pcb)),error=>error.code==='CONSTRAINT_VIOLATION');
});

test('logical roles, necks, and ground map through exact actual pin membership after net renaming',()=>{
  const b=board(),mapping={'3V3':'N$11','5V':'N$22',GND:'RETURN_REAL',DATA:'N$44'};
  for(const component of b.components)for(const pad of component.pads)pad.net=mapping[pad.net];
  const rules=bind(b,circuit({powerNets:[{name:'3V3',neckExceptions:[exception()]}]}));
  assert.equal(targetWidth('N$11',rules).widthMil,20);
  assert.deepEqual([...rules.groundNets],['RETURN_REAL']);
  assert.equal(rules.roleContext.netRoles['N$22'],'power');
  assert.equal(rules.roleContext.netRoles.N$44,'signal');
  assert.equal(rules.neckExceptions['N$11'][0].pad,'A.1');
  assert.deepEqual(rules.requiredRouting.mapping,mapping);
  assert.throws(()=>targetWidth('3V3',rules),/未绑定/);
});

test('missing source or incomplete actual board never falls back to default rules',()=>{
  for(const c of [null,{},circuit({})]){
    const b=board();if(c?.nets)b.readIntegrity.complete=false;
    assert.throws(()=>bindRequiredRoutingRules(b,buildRules(),c),error=>error.code==='CONSTRAINT_VIOLATION');
  }
  const missing=board();missing.components[0].pads.splice(0,1);
  assert.throws(()=>bind(missing),/缺失或拆分/);
  const unnamed=board();delete unnamed.components[0].pads[0].padNumber;
  assert.throws(()=>bind(unnamed),/缺少编号/);
});

test('split, merged, unknown pad networks, and foreign copper are refused',()=>{
  const split=board();split.components[1].pads[0].net='SPLIT';
  assert.throws(()=>bind(split),/绑定/);
  const merged=board();for(const component of merged.components)component.pads[1].net='3V3';
  assert.throws(()=>bind(merged),/合并/);
  const unknown=board();unknown.components[0].pads.push({...unknown.components[0].pads[0],padNumber:'99',net:'UNDECLARED'});
  assert.throws(()=>bind(unknown),/不在源契约/);
  for(const field of ['lines','vias']){
    const b=board();b[field].push({net:'FOREIGN'});
    assert.throws(()=>bind(b),/铜箔网络不在源契约/);
  }
});

test('all duplicate physical pads must belong to the same logical pin and actual net',()=>{
  const b=board();b.components[0].pads.push({...b.components[0].pads[0],x:125});
  assert.equal(targetWidth('3V3',bind(b)).widthMil,20);
  b.components[0].pads.at(-1).net='5V';
  assert.throws(()=>bind(b),/缺失或拆分/);
  b.components[0].pads.at(-1).net='';
  assert.throws(()=>bind(b),/缺失或拆分/);
});

test('duplicate source names or pin membership are rejected before binding',()=>{
  const duplicateName=circuit();duplicateName.nets[1].name='3V3';
  assert.throws(()=>bind(board(),duplicateName),/重复网络/);
  const duplicatePin=circuit();duplicatePin.nets[1].pins.push('A.1');
  assert.throws(()=>bind(board(),duplicatePin),/重复引脚/);
});

test('invalid neck declarations reject instead of silently restoring a narrow default',()=>{
  const invalid=[{reason:''},{reason:' '},{pad:'A.2'},{pad:'UNKNOWN.1'},{layer:15},{layer:2},
    {minWidthMil:0},{minWidthMil:4},{minWidthMil:21},{maxDistanceMil:0},{maxLengthMil:0}];
  for(const changes of invalid)
    assert.throws(()=>bind(board(),circuit({powerNets:[{name:'3V3',neckExceptions:[exception(changes)]}]})),/颈缩例外/);
  assert.throws(()=>bind(board(),circuit({powerNets:[{name:'3V3',neckExceptions:{}}]})),/必须为数组/);
  assert.throws(()=>bind(board(),circuit({powerNets:[{name:'3V3',neckExceptions:[exception(),exception()]}]})),/颈缩例外/);
});

test('a neck is limited by actual pad, layer, minimum width, radius, and cumulative length',()=>{
  const b=board(),rules=bind(b,circuit({powerNets:[{name:'3V3',neckExceptions:[exception()]}]}));
  const neck=segment({x2:150,widthMil:8});
  assert.equal(widthCheck(checkSegment(b,neck,rules,{anchor:'start'})).status,'PASS');
  for(const changes of [{widthMil:6},{layerId:2},{x2:190},{x1:500,x2:550}])
    assert.equal(widthCheck(checkSegment(b,{...neck,...changes},rules,{anchor:'none'})).status,'FAIL');
  const path=request('connect_path',{net:'3V3',segments:[neck,segment({x1:150,x2:180,widthMil:8})]});
  assert.equal(verifyRequiredRoutingRequest(b,path,rules).ok,true);
  path.parameters.segments[1].x2=179;path.parameters.segments[1].y2=210;
  assert.equal(verifyRequiredRoutingRequest(b,path,rules).ok,false);
});

test('pour-only rejects ordinary ground lines while preserving dedicated ground-via admission',()=>{
  const b=board(),base=bind(b),ground=segment({net:'GND',y1:800,y2:800,widthMil:8});
  b.nativeHoleRules={supported:true,holeClearanceMil:11}; // Explicit synthetic native rule for this admission fixture.
  const rules=bindFanoutRules(b,base,{pads:[],docs:[{docType:'PCB',recs:[]}]},circuit());
  assert.equal(pathCandidates(b,{net:'GND',from:{ref:'A',padNumber:'3'},to:{ref:'B',padNumber:'3'}},rules).reason,'GROUND_STRATEGY');
  assert.equal(checkSegment(b,ground,rules).ok,false);
  assert.equal(verifyRequiredRoutingRequest(b,request('create_segment',ground),rules).ok,false);
  assert.equal(verifyRequiredRoutingRequest(b,request('connect_path',{net:'GND',segments:[ground]}),rules).ok,false);
  const via={net:'GND',x:200,y:800,diameterMil:24,holeMil:12};
  assert.equal(checkVia(b,via,rules,{allowGroundAccess:true}).ok,true);
  assert.equal(checkVia(b,via,rules).ok,false,'ordinary create_via still needs the existing ground planning gate');
  assert.equal(verifyRequiredRoutingRequest(b,request('create_via',via),rules).ok,false);
  const mixed=request('connect_path',{net:'DATA',segments:[segment({net:'DATA',y1:1100,y2:1100,widthMil:8})],vias:[via]});
  assert.equal(verifyRequiredRoutingRequest(b,mixed,rules).ok,false);
  assert.equal(verifyRequiredRoutingRequest(b,request('create_via',{...via,net:'UNKNOWN'}),rules).ok,false);
  assert.equal(checkVia(b,{...via,net:'UNKNOWN'},rules).ok,false);
});

test('explicit route mode permits ground traces without changing ground role membership',()=>{
  const b=board(),rules=bind(b,circuit({gndByPour:false})),ground=segment({net:'GND',y1:800,y2:800,widthMil:8});
  assert.equal(rules.gndByPour,false);
  assert.equal(rules.groundNets.has('GND'),true);
  assert.equal(checkSegment(b,ground,rules).ok,true);
  assert.equal(verifyRequiredRoutingRequest(b,request('create_segment',ground),rules).ok,true);
});

const localConstraints=()=>({pcb:{layers:2,localRepair:{maxRemovedLines:4,maxAddedLines:6,maxAreaMil2:200000}}});
const localBoard=()=>({...board(),lines:[{id:'old',...segment()}]});
const localParameters=(widthMil=20)=>({net:'3V3',lineIds:['old'],x0:80,y0:180,x1:620,y1:280,widthMil,unit:'mil',segments:[
  segment({x2:100,y2:250,widthMil}),segment({y1:250,y2:250,widthMil}),segment({x1:600,y1:250,widthMil})]});
const localPlan=(b=localBoard(),P=localParameters(),rules=bind(b,circuit(localConstraints().pcb)))=>
  buildLocalPlan(b,localConstraints(),P,{taskId:'required-local',revision:3,owned:new Set(['old']),rules});

test('bound local replacement rejects legacy power width and binds its source contract hash',()=>{
  const b=localBoard();
  assert.throws(()=>localPlan(b,localParameters(8)),/线宽|检查/);
  const plan=localPlan(b);
  assert.equal(plan.requiredRoutingHash,bind(b,circuit(localConstraints().pcb)).requiredRouting.contractSha256);
  assert.ok(plan.segments.every(line=>line.widthMil===20));
});

test('replace_copper checks the verified local plan rather than a planHash-only request',()=>{
  const b=localBoard(),rules=bind(b,circuit(localConstraints().pcb)),plan=localPlan(b);
  const req=request('replace_copper',{planHash:plan.planHash,unit:'mil'});
  const after={...b,lines:plan.segments.map((line,i)=>({...line,id:'new-'+i}))};
  assert.equal(verifyOutcome(b,after,req,{localPlan:plan},rules).ok,true);
  const narrow=structuredClone(plan);narrow.segments[0].widthMil=8;
  assert.equal(verifyOutcome(b,{...after,lines:narrow.segments.map((line,i)=>({...line,id:'new-'+i}))},req,{localPlan:narrow},rules).ok,false);
  assert.equal(verifyOutcome(b,after,req,{},rules).ok,false);
});

test('replacement neck accounting removes old copper before measuring the new path',()=>{
  const b=board(),cons=localConstraints();
  cons.pcb.powerNets=[{name:'3V3',neckExceptions:[exception({maxLengthMil:50})]}];
  b.lines=[{id:'old-neck',...segment({x2:140,widthMil:8})},{id:'old-main',...segment({x1:140})}];
  const rules=bind(b,circuit(cons.pcb));
  const P={...localParameters(),lineIds:['old-neck','old-main'],segments:[segment({x2:130,widthMil:8}),
    segment({x1:130,x2:180,y2:250}),segment({x1:180,x2:550,y1:250,y2:250}),segment({x1:550,y1:250})]};
  const plan=buildLocalPlan(b,cons,P,{taskId:'neck-replacement',revision:1,owned:new Set(P.lineIds),rules});
  const after={...b,lines:plan.segments.map((line,i)=>({...line,id:'replacement-'+i}))};
  assert.equal(verifyRequiredRoutingRequest(b,request('connect_path',{net:plan.net,segments:plan.segments}),rules).ok,false,'old 40mil plus new 30mil would exceed 50mil');
  assert.equal(verifyOutcome(b,after,request('replace_copper',{planHash:plan.planHash}),{localPlan:plan},rules).ok,true);
});

let fixtureNumber=0;
async function taskFixture(callback){
  const id='test-required-routing-'+process.pid+'-'+fixtureNumber++,d=ensureTaskDirs(id);
  try{return await callback(id,d);}finally{
    const target=path.resolve(d.base),root=path.resolve(taskDirs('').base);
    assert.equal(path.dirname(target),root);assert.equal(path.basename(target),id);
    fs.rmSync(target,{recursive:true,force:true});
  }
}
function localTask(id,d,{legacy=false}={}){
  const b=localBoard(),constraints=localConstraints(),c=circuit({...constraints.pcb,layoutOnly:false});
  writeState(id,{status:'ACTIVE',revision:3});
  writeJson(path.join(d.evidenceDir,'source-contract.json'),c);
  const prior={...b,lines:[]},beforeFile='before-owned.json';
  writeJson(path.join(d.evidenceDir,beforeFile),{board:prior});
  appendOperation(id,{kind:'prepare',operationId:'owned',requestHash:'owned-hash',beforeEvidence:beforeFile,beforePhysicalHash:physicalHash(prior)});
  appendOperation(id,{kind:'commit',operationId:'owned',requestHash:'owned-hash',diff:{createdLineIds:['old']}});
  const rules=legacy?buildRules(constraints):bind(b,c);
  const plan=buildLocalPlan(b,constraints,localParameters(legacy?8:20),{taskId:id,revision:3,owned:new Set(['old']),rules});
  writeJson(path.join(d.candidatesDir,'local-'+plan.planHash+'.json'),plan);
  return {b,constraints,c,plan};
}

test('real local plan loading rebinds the source contract without touching EDA',async()=>taskFixture(async(id,d)=>{
  const {b,constraints,plan}=localTask(id,d);
  assert.deepEqual(await loadLocalPlan(id,plan.planHash,b,constraints),plan);
  const changed=circuit({...constraints.pcb,layoutOnly:false});changed.nets[0].name='RENAMED_SUPPLY';
  writeJson(path.join(d.evidenceDir,'source-contract.json'),changed);
  await assert.rejects(()=>loadLocalPlan(id,plan.planHash,b,constraints),/绑定不符/);
}));

test('real local loading refuses missing source and legacy narrow plans rather than accepting defaults',async()=>{
  await taskFixture(async(id,d)=>{
    const {b,constraints,plan}=localTask(id,d);
    fs.unlinkSync(path.join(d.evidenceDir,'source-contract.json'));
    await assert.rejects(()=>loadLocalPlan(id,plan.planHash,b,constraints),/缺少源电路契约/);
  });
  await taskFixture(async(id,d)=>{
    const {b,constraints,plan}=localTask(id,d,{legacy:true});
    await assert.rejects(()=>loadLocalPlan(id,plan.planHash,b,constraints),/线宽|检查/);
  });
});

test('recovery reconstructs required rules from the actual before-board and source contract',async()=>taskFixture(async(id,d)=>{
  const b=board(),constraints={pcb:{layers:2}},req=request('create_segment',segment({widthMil:8}));
  writeJson(path.join(d.evidenceDir,'source-contract.json'),circuit());
  const before={request:req,board:b,constraints},rules=recoveryVerificationRules(id,before);
  assert.equal(targetWidth('3V3',rules).widthMil,20);
  assert.equal(verifyOutcome(b,{...b,lines:[{id:'narrow',...req.parameters}]},req,{},rules).ok,false);
  const full=request('create_segment',segment());
  assert.equal(verifyOutcome(b,{...b,lines:[{id:'full',...full.parameters}]},full,{},rules).ok,true);
  fs.unlinkSync(path.join(d.evidenceDir,'source-contract.json'));
  assert.throws(()=>recoveryVerificationRules(id,before),/缺少源电路契约/);
}));

test('readback matching narrow power or ordinary ground geometry cannot authorize recovery',()=>{
  const b=board(),rules=bind(b);
  const narrow=request('connect_path',{net:'3V3',widthMil:8,segments:[segment({widthMil:8})]});
  assert.equal(verifyOutcome(b,{...b,lines:[{id:'narrow',...narrow.parameters.segments[0]}]},narrow,{},rules).ok,false);
  const ground=request('create_segment',segment({net:'GND',y1:800,y2:800,widthMil:8}));
  assert.equal(verifyOutcome(b,{...b,lines:[{id:'ground',...ground.parameters}]},ground,{},rules).ok,false);
  const groundVia=request('create_via',{net:'GND',x:200,y:800,diameterMil:24,holeMil:12});
  assert.equal(verifyOutcome(b,{...b,vias:[{id:'ground-via',...groundVia.parameters}]},groundVia,{},rules).ok,false);
});

async function controlledAction(action,parameters,{source=true}={}){
  return taskFixture(async(id,d)=>{
    let actual={ok:true,...board(),project:{pcbUuid:'synthetic-pcb'}},writes=0;
    const constraints={pcb:{layers:2}},archive=path.join(d.evidenceDir,'synthetic-review.txt');
    fs.writeFileSync(archive,'Isolated synthetic review fixture.');
    const state={status:'READY',revision:0,attemptId:'synthetic-attempt',geometryHash:geometryHash(actual),
      bindings:{projectPath:path.join(d.base,'synthetic.eprj3'),targetDir:d.base,sourceHash:'synthetic-source',netlistSha256:'synthetic-netlist',constraintsSha256:'synthetic-constraints'},
      workflow:initialWorkflow()};
    const review={reviewId:'synthetic-review',revision:0,bindings:state.bindings,layoutFingerprint:layoutFingerprint(actual),
      files:[{path:archive,sha256:sha256(fs.readFileSync(archive))}],layout:{status:'PASS'},project:{status:'PASS'},nativeDrcGate:{ok:true,status:'PASS'}};
    state.workflow.currentReview=review;
    writeState(id,approveReviewedLayout(state,review,actual,{approved:true,approvedBy:'user',reviewId:review.reviewId,source:'Isolated synthetic test approval'}));
    writeSession(id,{sessionId:'synthetic-only'});
    if(source)writeJson(path.join(d.evidenceDir,'source-contract.json'),circuit());
    const transport={execute:async args=>{
      const code=args[args.indexOf('--code-file')+1];
      if(code.endsWith('agent-observe.js'))return {ok:true,value:structuredClone(actual)};
      const arg=JSON.parse(args[args.indexOf('--args')+1]);
      if(code.includes('.preflight-')){
        const text=fs.readFileSync(arg.path,'utf8');
        assert.equal(sha256(text),arg.argsSha256);
        fs.writeFileSync(arg.probePath,JSON.stringify({...arg.execution,schema:'pcb-native-dispatch-probe/v1',nonce:arg.nonce}));
        return {ok:true,value:{ok:true,finished:true,path:arg.path,nonce:arg.nonce,execution:arg.execution,argsText:text}};
      }
      assert.match(code,/dispatch-.*-native\.js$/,'unexpected operation must never reach a real CLI');
      const payload=JSON.parse(fs.readFileSync(arg.__argsFile,'utf8'));writes++;
      assert.equal(sha256(fs.readFileSync(arg.__argsFile)),arg.__argsSha256);
      if(payload.action==='create_segment')actual={...actual,lines:[...actual.lines,{id:'synthetic-new',...payload.parameters}]};
      else throw Error('Unexpected synthetic mutation');
      fs.writeFileSync(payload.execution.finishedPath,JSON.stringify({...payload.execution,finished:true,writeStarted:true,
        phase:'executed',created:[{kind:'line',id:'synthetic-new'}]}));
      return {ok:true,value:{ok:true}};
    }};
    const req={taskId:id,operationId:'synthetic-operation',attemptId:state.attemptId,observedRevision:0,action,parameters:{...parameters,unit:'mil'}};
    const result=await withCliTransport(transport,()=>executeAction(id,req,{constraints}));
    return {result,writes,state:readState(id),operations:readOperations(id)};
  });
}

test('controlled executor rejects missing contracts, narrow power, unknown vias, and standalone ground before dispatch',async()=>{
  const cases=[['create_segment',segment({widthMil:8}),{}],['create_segment',segment(),{source:false}],
    ['create_via',{net:'UNKNOWN',x:200,y:800,diameterMil:24,holeMil:12},{}],
    ['create_via',{net:'GND',x:200,y:800,diameterMil:24,holeMil:12},{}],
    ['connect_path',{net:'5V',widthMil:8,segments:[segment({net:'5V',y1:500,y2:500,widthMil:8})]},{}]];
  for(const [action,parameters,options] of cases){
    const result=await controlledAction(action,parameters,options);
    assert.equal(result.result.ok,false);assert.equal(result.result.status,'REJECTED');
    assert.equal(result.writes,0);assert.equal(result.state.revision,0);
    assert.equal(result.operations.some(operation=>operation.kind==='prepare'||operation.kind==='geometry-dispatch'),false);
  }
});

test('controlled executor accepts full-width power and signal only after normal readback proof',async()=>{
  for(const parameters of [segment(),segment({net:'DATA',y1:1100,y2:1100,widthMil:8})]){
    const result=await controlledAction('create_segment',parameters);
    assert.equal(result.result.ok,true);assert.equal(result.result.status,'ACCEPTED');
    assert.equal(result.writes,1);assert.equal(result.state.revision,1);
    assert.equal(result.operations.filter(operation=>operation.kind==='commit').length,1);
  }
});
