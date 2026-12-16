import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { taskDirs, ensureTaskDirs, writeJson, writeState, readState, physicalHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { nodeEnv } from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {runAgentCommand} from '../../pcb-agent.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {projectFileManifest} from '../../02-pcb-generator/assets/runtime/interactive/project-manifest.mjs';
import {completionVerifierIdentity,evaluatePcbCompletion,verifyCompletionRequiredQuality} from '../../02-pcb-generator/assets/runtime/interactive/completion.mjs';
import {layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {verifyFinalNetlists} from '../../02-pcb-generator/assets/runtime/interactive/final-netlist.mjs';
import {parseJlcNetlist} from '../../02-pcb-generator/assets/runtime/workflow/lib/jlc-netlist.mjs';

test('status invalidates saved verification after artifact/input tampering or a copied parent receipt', () => {
  const id = 'test-status-' + process.pid, dirs = ensureTaskDirs(id);
  const taskFile = path.resolve('tasks/agent', id + '.json');
  const project = path.join(dirs.base, 'board.eprj3'), netlist = path.join(dirs.base, 'input.net');
  const constraints = path.join(dirs.base, 'constraints.json');
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const status = () => {
    const r = spawnSync(process.execPath, ['pcb-agent.mjs', 'status', '--task', taskFile], { encoding: 'utf8', windowsHide: true, env: nodeEnv() });
    return { code: r.status, result: JSON.parse(r.stdout) };
  };
  try {
    fs.writeFileSync(project, 'native fixture'); fs.writeFileSync(netlist, 'independent fixture'); writeJson(constraints, {});
    writeJson(taskFile, { schema: 'pcb-interactive-task/v1', taskId: id, mode: 'interactive',
      source: path.resolve('05-tests/fixtures/eprj3/schematic-only-filter'), netlist, constraints });
    writeState(id, { status: 'PARTIAL_SAVED', revision: 1, geometryHash: 'same',
      bindings: { projectPath: project, netlistSha256: sha(netlist), constraintsSha256: sha(constraints) } });
    const final = { revision: 1, geometryHash: 'same', projectPath: project, finalStatus: 'PARTIAL_VERIFIED',
      verified: ['BOARD_READABLE'], notRun: ['DFM'], deliveryFiles: [{ path: 'board.eprj3', bytes: fs.statSync(project).size, sha256: sha(project) }] };
    const finalFile = path.join(taskDirs(id).evidenceDir, 'finalize.json'); writeJson(finalFile, final);
    assert.equal(status().result.finalStatus, 'PARTIAL_VERIFIED');
    assert.equal(status().result.verification.scope,'legacy-partial-cold-receipt');
    const added=path.join(dirs.base,'added.epcb2');fs.writeFileSync(added,'unexpected native document');
    assert.equal(status().result.verification.filesMatch,false);fs.unlinkSync(added);
    fs.unlinkSync(project);assert.equal(status().result.verification.filesMatch,false);fs.writeFileSync(project,'native fixture');
    writeJson(finalFile,{...final,target:'pcb',finalStatus:'PCB_VERIFIED',completion:{eligible:true}});
    const labelOnly=status();assert.equal(labelOnly.result.finalStatus,'NOT_VERIFIED');
    assert.equal(labelOnly.result.verification.requiredQualityCurrent,false);
    writeJson(finalFile,final);assert.equal(status().result.finalStatus,'PARTIAL_VERIFIED');
    const previous=readState(id);
    writeJson(constraints,{pcb:{boardThickness:{unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Explicit project target'}}});
    writeState(id,{...previous,bindings:{...previous.bindings,constraintsSha256:sha(constraints)},workflow:{stage:'ROUTING',reviewRequired:true,
      currentReview:{reviewId:'legacy-review',project:{status:'PASS'},files:[{path:project,sha256:sha(project)}]},routingApproval:{approved:true}}});
    const historical=status();assert.equal(historical.result.finalStatus,'NOT_VERIFIED');
    assert.equal(historical.result.verification.current,false);assert.equal(historical.result.workflow.routingApproved,false);
    assert.equal(historical.result.verification.boardThickness.ok,false);
    writeJson(constraints,{});writeState(id,previous);
    fs.writeFileSync(project, 'modified native fixture');
    const changed = status(); assert.equal(changed.code, 1); assert.equal(changed.result.finalStatus, 'NOT_VERIFIED');
    assert.deepEqual(changed.result.verification.verified, []);
    fs.writeFileSync(project, 'native fixture'); writeJson(constraints, { changed: true });
    assert.equal(status().result.verification.inputsMatch, false);
    writeJson(constraints, {}); writeJson(finalFile, { ...final, projectPath: path.join(dirs.base, 'parent.eprj3') });
    assert.equal(status().result.verification.current, false);
  } finally {
    fs.rmSync(dirs.base, { recursive: true, force: true });
    if (fs.existsSync(taskFile)) fs.unlinkSync(taskFile);
  }
});

test('finalize target rejects invalid values before loading a task and never silently applies to another command',async()=>{
  for(const target of [true,'','complete','PCB','manufacture']){
    const result=await runAgentCommand('finalize',{target});
    assert.equal(result.ok,false);assert.equal(result.error.code,'PROTOCOL_INVALID');assert.match(result.error.message,/--target/);
  }
  const unrelated=await runAgentCommand('status',{target:'pcb'});assert.equal(unrelated.ok,false);assert.match(unrelated.error.message,/only by finalize and route/);
  for(const target of ['partial','pcb']){
    const valid=await runAgentCommand('finalize',{target});assert.match(valid.error.message,/--task/);assert.doesNotMatch(valid.error.message,/--target/);
  }
});

test('PCB status and closed check recompute native copper and reject stale or forged completion evidence',async t=>{
  // This minimal native-format fixture tests evidence consumption, not a real EDA acceptance run.
  const id='test-status-complete-'+process.pid,dirs=ensureTaskDirs(id),taskFile=path.resolve('tasks/agent',id+'.json');
  t.after(()=>{fs.rmSync(dirs.base,{recursive:true,force:true});if(fs.existsSync(taskFile))fs.unlinkSync(taskFile);});
  const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const source=path.resolve('05-tests/fixtures/eprj3/schematic-only-filter'),sourceHash=crypto.createHash('sha256');
  const walk=directory=>{for(const entry of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    const file=path.join(directory,entry.name);if(entry.isDirectory())walk(file);
    else{sourceHash.update(path.relative(source,file).replaceAll('\\','/')+':');sourceHash.update(fs.readFileSync(file));sourceHash.update('\n');}
  }};walk(source);
  const project=path.join(dirs.base,'board.eprj3'),netlist=path.join(dirs.base,'nets.json'),constraintsFile=path.join(dirs.base,'constraints.json');
  const constraints={pcb:{connectors:[],groundNets:[],powerNets:[],outline:[0,0,'L',0,300,300,300,300,0,0,0]}};
  const record=(type,id,body)=>JSON.stringify({type,id,ticket:1})+'||'+JSON.stringify(body)+'|\n';
  writeJson(project,{profile:{schematics:{sch:{uuid:'sch'}},pcbs:{pcb:{uuid:'pcb'}}}});fs.mkdirSync(path.join(dirs.base,'pcb'));
  const pcbFile=path.join(dirs.base,'pcb','PCB1.epcb2');
  fs.writeFileSync(pcbFile,record('DOCHEAD','pcb',{docType:'PCB',uuid:'pcb'})
    +record('LAYER','top',{layerId:1,layerType:'TOP',use:true})+record('LAYER','bottom',{layerId:2,layerType:'BOTTOM',use:true})
    +record('POLY','outline',{layerId:11,path:constraints.pcb.outline})
    +record('COMPONENT','component',{x:100,y:100,angle:0,layerId:1,attrs:{Designator:'TEST1',Footprint:'footprint',Device:'device','Unique ID':'unique'}})
    +record('DOCHEAD','footprint',{docType:'FOOTPRINT',uuid:'footprint'})
    +record('PAD','pad',{num:'1',centerX:0,centerY:0,layerId:1,netName:'SIGNAL',padAngle:0,defaultPad:{padType:'RECT',width:20,height:20}}));
  const jlcNetlist={version:'2.0.0',components:{component:{props:{Designator:'TEST1',DeviceName:'test-part',Name:'test-value',
    Footprint:'footprint',Device:'device','Unique ID':'unique'},pinInfoMap:{1:{number:'1',net:'SIGNAL'}}}}};
  const parsed=parseJlcNetlist(jlcNetlist),circuit={components:parsed.components,nets:parsed.nets};
  writeJson(netlist,{nets:circuit.nets});writeJson(constraintsFile,constraints);writeJson(path.join(dirs.evidenceDir,'source-contract.json'),circuit);
  writeJson(taskFile,{schema:'pcb-interactive-task/v1',taskId:id,mode:'interactive',source,netlist,constraints:constraintsFile});
  writeJson(dirs.taskFile,{schema:'pcb-interactive-task/v1',taskId:id,mode:'interactive',source,netlist,constraints:constraintsFile,_sourceTaskFile:taskFile});
  const board={project:{pcbUuid:'pcb',schematicUuid:'sch'},drc:[],readIntegrity:{complete:true},copperLayers:2,outline:{path:constraints.pcb.outline},lines:[],vias:[],pours:[],solidFills:[],
    components:[{componentId:'component',ref:'TEST1',x:100,y:100,rotationDeg:0,layerId:1,
      pads:[{padNumber:'1',net:'SIGNAL',x:100,y:100,w:20,h:20,rotationDeg:0,through:false,layerId:1}]}]};
  const bindings={projectPath:project,targetDir:dirs.base,sourceHash:sourceHash.digest('hex'),netlistSha256:sha(netlist),constraintsSha256:sha(constraintsFile)};
  const fingerprint=layoutFingerprint(board),state={status:'PCB_VERIFIED',revision:1,geometryHash:'current',bindings,
    workflow:{reviewRequired:true,stage:'ROUTING',currentReview:{reviewId:'review',layoutFingerprint:fingerprint,bindings,
      files:[{path:project,sha256:sha(project)}]},routingApproval:{approved:true,reviewId:'review',layoutFingerprint:fingerprint,source:'Synthetic test authorization'}}};
  writeState(id,state);writeSession(id,{sessionId:'cold',closedOk:true,closedAt:'2026-11-06',projectPath:project});
  const coldFile=path.join(dirs.evidenceDir,'cold-board.json');writeJson(coldFile,{taskId:id,revision:1,sessionId:'cold',nativePcbSha256:sha(pcbFile),board});
  const exported={ok:true,project:board.project,jlcNetlist,pcbNetlist:'[\nDESIGNATOR\nTEST1\nFOOTPRINT\npackage\n]'};
  const netlistChecks=verifyFinalNetlists(id,board,exported);assert.ok(Object.values(netlistChecks).every(check=>check.status==='PASS'),JSON.stringify(netlistChecks));
  const netlistFile=path.join(dirs.evidenceDir,'cold-netlist.json');writeJson(netlistFile,{taskId:id,revision:1,sessionId:'cold',exported,checks:netlistChecks});
  const physical=physicalHash(board,{nativePrecision:true});
  const final={ok:true,target:'pcb',finalStatus:'PCB_VERIFIED',revision:1,geometryHash:'current',projectPath:project,
    coldSessionClose:{ok:true,closed:true,sessionId:'cold',raw:{sessionId:'cold',status:'closed'}},
    steps:[{step:'close-writer',ok:true,detail:{ok:true,closed:true,sessionId:'writer',raw:{sessionId:'writer',status:'closed'}}},
      {step:'cold-open',ok:true,sessionId:'cold'}],
    deliveryFiles:projectFileManifest(project),coldBoardEvidence:{path:coldFile,sha256:sha(coldFile)},netlistEvidence:{path:netlistFile,sha256:sha(netlistFile)},
    coldOpenConsistent:true,countsConsistent:true,readIntegrity:{complete:true},fingerprintPrecisionMil:.0001,
    beforePhysicalHash:physical,afterPhysicalHash:physical,drc:{checked:true,total:0,byType:{}},
    unfinished:{totals:{unconnected:0},unconnectedNets:[]},verified:['BOARD_READABLE'],notRun:['DIFFERENTIAL_PAIR','EQUAL_LENGTH','DFM'],notVerified:[],
    completionVerifier:completionVerifierIdentity(),checks:{...netlistChecks,
      PROJECT_CONSTRAINTS:{status:'PASS',project:{ok:true,checks:[]}},ROUTING_GEOMETRY:{ok:true,status:'PASS'}}};
  final.requiredQuality=verifyCompletionRequiredQuality(id,final,constraints);assert.equal(final.requiredQuality.ok,true,JSON.stringify(final.requiredQuality));
  final.completion=evaluatePcbCompletion({target:'pcb',final,state,constraints,requiredQuality:final.requiredQuality,inputsCurrent:true,filesCurrent:true});
  assert.equal(final.completion.eligible,true,JSON.stringify(final.completion.blockers));
  const finalFile=path.join(dirs.evidenceDir,'finalize.json');writeJson(finalFile,final);
  const status=await runAgentCommand('status',{task:taskFile});assert.equal(status.finalStatus,'PCB_VERIFIED');assert.equal(status.verification.requiredQualityCurrent,true);
  const check=await runAgentCommand('check',{task:taskFile,scope:'board'});assert.equal(check.ok,true);assert.equal(check.evidenceMode,'closed-cold-evidence-read-only');
  assert.deepEqual(check.pending.map(item=>item.rule),['DFM']);
  const partial={...final,target:'partial',finalStatus:'PARTIAL_VERIFIED',notVerified:['TEST_UNVERIFIED'],completion:{eligible:true,status:'PCB_VERIFIED'}};
  writeJson(finalFile,partial);
  const partialStatus=await runAgentCommand('status',{task:taskFile});assert.equal(partialStatus.finalStatus,'PARTIAL_VERIFIED');
  assert.equal(partialStatus.verification.completion.target,'partial');assert.equal(partialStatus.verification.completion.eligible,false);
  assert.equal(partialStatus.verification.completion.status,'PARTIAL_VERIFIED');
  const partialCheck=await runAgentCommand('check',{task:taskFile,scope:'board'});assert.equal(partialCheck.ok,true);
  assert.equal(partialCheck.finalStatus,'PARTIAL_VERIFIED');assert.equal(partialCheck.pending.find(item=>item.rule==='TEST_UNVERIFIED').status,'NOT_VERIFIED');
  const partialColdBytes=fs.readFileSync(coldFile);
  for(const damage of ['missing','changed-bytes','wrong-hash']){
    if(damage==='missing')fs.unlinkSync(coldFile);
    if(damage==='changed-bytes')fs.appendFileSync(coldFile,'\n');
    if(damage==='wrong-hash')writeJson(finalFile,{...partial,coldBoardEvidence:{path:coldFile,sha256:'f'.repeat(64)}});
    const stale=await runAgentCommand('status',{task:taskFile});assert.equal(stale.finalStatus,'NOT_VERIFIED',damage);
    const staleCheck=await runAgentCommand('check',{task:taskFile,scope:'board'});assert.equal(staleCheck.ok,false,damage);
    assert.equal(staleCheck.evidenceMode,'closed-cold-evidence-read-only');
    fs.writeFileSync(coldFile,partialColdBytes);writeJson(finalFile,partial);
  }
  for(const key of ['netlist','constraints']){
    const original=fs.readFileSync(taskFile),definition=JSON.parse(original);delete definition[key];writeJson(taskFile,definition);
    const missingInput=await runAgentCommand('status',{task:taskFile});assert.equal(missingInput.finalStatus,'NOT_VERIFIED');assert.equal(missingInput.verification.inputsMatch,false);
    fs.writeFileSync(taskFile,original);
  }
  const taskBytes=fs.readFileSync(taskFile),redirectedTask=JSON.parse(taskBytes),otherNetlist=path.join(dirs.base,'other-netlist.json');
  fs.copyFileSync(netlist,otherNetlist);redirectedTask.netlist=otherNetlist;writeJson(taskFile,redirectedTask);
  assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'NOT_VERIFIED');fs.writeFileSync(taskFile,taskBytes);
  const storedTaskBytes=fs.readFileSync(dirs.taskFile);
  for(const key of ['netlist','constraints']){
    const definition=JSON.parse(taskBytes),stored=JSON.parse(storedTaskBytes),unbound=structuredClone(state);
    delete definition[key];delete stored[key];delete unbound.bindings[key==='netlist'?'netlistSha256':'constraintsSha256'];
    writeJson(taskFile,definition);writeJson(dirs.taskFile,stored);writeState(id,unbound);
    const optionalInput=await runAgentCommand('status',{task:taskFile});assert.equal(optionalInput.finalStatus,'PARTIAL_VERIFIED',key+': '+JSON.stringify(optionalInput.verification));
    assert.equal(optionalInput.verification.requiredQuality.frozenNativeCurrent,true);
    assert.equal(optionalInput.verification.completion.eligible,false);
    fs.writeFileSync(taskFile,taskBytes);fs.writeFileSync(dirs.taskFile,storedTaskBytes);writeState(id,state);
  }
  writeJson(finalFile,{...partial,completionVerifier:{...partial.completionVerifier,sha256:'e'.repeat(64)}});
  assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'NOT_VERIFIED');
  writeJson(finalFile,final);
  for(const input of [netlist,constraintsFile]){
    const original=fs.readFileSync(input);fs.writeFileSync(input,'{}');
    const changedInput=await runAgentCommand('status',{task:taskFile});assert.equal(changedInput.finalStatus,'NOT_VERIFIED');
    assert.equal(changedInput.verification.inputsMatch,false);fs.writeFileSync(input,original);
    assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'PCB_VERIFIED');
  }
  const coldBytes=fs.readFileSync(coldFile),coldRecord=JSON.parse(coldBytes);
  delete coldRecord.board.drc;writeJson(coldFile,coldRecord);writeJson(finalFile,{...final,coldBoardEvidence:{path:coldFile,sha256:sha(coldFile)}});
  assert.equal((await runAgentCommand('check',{task:taskFile,scope:'board'})).ok,false);
  fs.writeFileSync(coldFile,coldBytes);writeJson(finalFile,final);
  assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'PCB_VERIFIED');
  writeJson(finalFile,{...final,requiredQuality:{...final.requiredQuality,verifierSha256:'f'.repeat(64)}});
  assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'NOT_VERIFIED');
  writeJson(finalFile,{...final,completionVerifier:{...final.completionVerifier,sha256:'e'.repeat(64)}});
  assert.equal((await runAgentCommand('status',{task:taskFile})).finalStatus,'NOT_VERIFIED');
  writeJson(finalFile,final);fs.writeFileSync(pcbFile,fs.readFileSync(pcbFile,'utf8')+record('LINE','added',{netName:'SIGNAL',layerId:1,startX:100,startY:100,endX:200,endY:100,width:2}));
  const changed=await runAgentCommand('check',{task:taskFile,scope:'board'});assert.equal(changed.ok,false);assert.equal(changed.finalStatus,'NOT_VERIFIED');
  writeJson(finalFile,{...partial,deliveryFiles:projectFileManifest(project)});
  const rehashedPartial=await runAgentCommand('status',{task:taskFile});assert.equal(rehashedPartial.finalStatus,'NOT_VERIFIED');
  assert.equal(rehashedPartial.verification.requiredQuality.frozenNativeCurrent,false);
});
