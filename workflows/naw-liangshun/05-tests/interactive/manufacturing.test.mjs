import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manufacturingPreflight, currentProjectFiles, runManufacturingSession,manufacturingStatus,manufactureTask } from '../../02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';
import { parseManufacturingTable, readManufacturingZip, verifyBom, verifyPnp, verifyGerber, verifyManufacturingFiles, manufacturingModel } from '../../02-pcb-generator/assets/runtime/interactive/manufacturing-files.mjs';
import { physicalHash,ensureTaskDirs,writeJson,appendOperation,writeState } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { writeSession } from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import { sha256 } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {completionVerifierIdentity,evaluatePcbCompletion} from '../../02-pcb-generator/assets/runtime/interactive/completion.mjs';

// Isolated synthetic manufacturing data; never used as a real engineering receipt.
const component={ref:'PART-A',footprint:'TEST_2',value:'10k',manufacturerPart:'M-TEST',supplierPart:'C-TEST',
  x:5,y:5,midX:5,midY:5,rotation:90,layer:1,centerSupported:true,inBom:true,inPnp:true};
const model={components:[component],holes:[{x:2,y:3,diameter:.6,plated:true}],copperLayers:[1,2],
  outlineSegments:[{x1:0,y1:0,x2:0,y2:10},{x1:0,y1:10,x2:10,y2:10},{x1:10,y1:10,x2:10,y2:0},{x1:10,y1:0,x2:0,y2:0}]};
const bom='Quantity\tDesignator\tFootprint\tValue\tManufacturer Part\tSupplier Part\n1\tPART-A\tTEST_2\t10k\tM-TEST\tC-TEST\n';
const pnp='Designator\tFootprint\tValue\tRef X\tRef Y\tMid X\tMid Y\tLayer\tRotation\n"PART-A"\t"TEST_2"\t"10k"\t"5mm"\t"5mm"\t"5mm"\t"5mm"\t"T"\t"90"\n';
const gerber=(commands,layer='TopLayer')=>'G04 Layer: '+layer+'*\n%FSLAX45Y45*%\n%MOMM*%\n%ADD10C,0.2*%\nG54D10*\n'+commands+'\nM02*\n';
const drill=';TYPE=PLATED\nM48\nMETRIC,LZ\nT01C0.6\n%\nG90\nT01\nX2.000Y3.000\nM30\n';
const entries=()=>new Map([
  ['Gerber_TopLayer.GTL',Buffer.from(gerber('G01X500000Y500000D03*'))],
  ['Gerber_BottomLayer.GBL',Buffer.from(gerber('G01X200000Y300000D03*','BottomLayer'))],
  ['Gerber_BoardOutlineLayer.GKO',Buffer.from(gerber('G01X0Y0D02*\nG01X0Y1000000D01*\nG01X1000000Y1000000D01*\nG01X1000000Y0D01*\nG01X0Y0D01*','BoardOutlineLayer'))],
  ['Drill_PTH_Through.DRL',Buffer.from(drill)],
]);
function crc32(buffer){let c=0xffffffff;for(const byte of buffer){c^=byte;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return(c^0xffffffff)>>>0;}
function storedZip(files){const locals=[],central=[];let offset=0;
  for(const [name,data] of files){const n=Buffer.from(name),header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt32LE(crc32(data),14);header.writeUInt32LE(data.length,18);header.writeUInt32LE(data.length,22);header.writeUInt16LE(n.length,26);
    const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc32(data),16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
    locals.push(header,n,data);central.push(c,n);offset+=header.length+n.length+data.length;}
  const c=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.size,8);end.writeUInt16LE(files.size,10);end.writeUInt32LE(c.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,c,end]);
}
function tempDirectory(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-manufacturing-test-'));t.after(()=>{const resolved=path.resolve(dir),root=path.resolve(os.tmpdir())+path.sep;assert.ok(resolved.startsWith(root));fs.rmSync(resolved,{recursive:true,force:true});});return dir;}

test('BOM validates exact references, quantities, footprints and material fields',()=>{
  assert.equal(verifyBom(bom,model).status,'PASS');
  for(const invalid of [bom.replace('1\tPART-A','2\tPART-A'),bom.replace('PART-A','OTHER'),bom.replace('TEST_2\t10k','TEST_3\t10k'),bom.replace('M-TEST','M-WRONG'),bom.replace('C-TEST','C-WRONG'),bom+bom.split('\n')[1]+'\n'])assert.equal(verifyBom(invalid,model).status,'NOT_VERIFIED');
  assert.equal(verifyBom(bom,{...model,components:[component,{...component,ref:'MISSING'}]}).status,'NOT_VERIFIED');
});
test('PnP checks actual reference/centroid coordinates, side, angle, identity and explicit units',()=>{
  assert.equal(verifyPnp(pnp,model).status,'PASS');
  for(const invalid of [pnp.replace('"5mm"','"6mm"'),pnp.replace('"90"','"0"'),pnp.replace('"T"','"B"'),pnp.replace('"5mm"','"5"'),pnp.replace('TEST_2','OTHER'),pnp+pnp.split('\n')[1]+'\n'])assert.equal(verifyPnp(invalid,model).status,'NOT_VERIFIED');
  assert.equal(verifyPnp(pnp,{...model,components:[{...component,centerSupported:false}]}).status,'NOT_VERIFIED');
  const bottom={...model,components:[{...component,layer:2,rotation:270}]};assert.equal(verifyPnp(pnp.replace('"T"','"B"').replace('"90"','"270"'),bottom).status,'PASS');
});
test('table parsing handles quoted delimiters and rejects incomplete rows/quotes',()=>{
  assert.deepEqual(parseManufacturingTable('A,B\n"one,two","three"\n'),[{A:'one,two',B:'three'}]);
  assert.throws(()=>parseManufacturingTable('A,B\n"one,two'),/Truncated/);
  assert.throws(()=>parseManufacturingTable('A,B\n1\n'),/column/);
});
test('Gerber layer, closed outline and drill geometry are checked independently of file size',()=>{
  assert.ok(Object.values(verifyGerber(entries(),model)).every(c=>c.status==='PASS'));
  const mutate=[
    e=>e.delete('Gerber_BottomLayer.GBL'),
    e=>e.set('Gerber_TopLayer.GTL',Buffer.from(gerber('G01X500000Y500000D03*','BottomLayer'))),
    e=>e.set('Gerber_TopLayer.GTL',Buffer.from('nonempty but not a Gerber file')),
    e=>e.set('Gerber_BoardOutlineLayer.GKO',Buffer.from(gerber('G01X0Y0D02*\nG01X0Y1000000D01*'))),
    e=>e.set('Gerber_BoardOutlineLayer.GKO',Buffer.from(gerber('G01X0Y0D02*\nG02X0Y1000000I0J1000000D01*'))),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('X2.000','X2.100'))),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('T01C0.6','T01C0.7'))),
    e=>e.delete('Drill_PTH_Through.DRL'),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('X2.000Y3.000','X2.000Y3.000G85X2.500Y3.000'))),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('X2.000Y3.000\nM30','M30\nX2.000Y3.000'))),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('METRIC,LZ','METRIC,LZ\nINCH,LZ'))),
    e=>e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('G90','G91'))),
  ];
  for(const change of mutate){const e=entries();change(e);assert.ok(Object.values(verifyGerber(e,model)).some(c=>c.status==='NOT_VERIFIED'));}
});
test('four active copper layers require both explicit inner files and no extra layer',()=>{
  const e=entries(),m={...model,copperLayers:[1,2,15,16]};
  assert.equal(verifyGerber(e,m).GERBER_COPPER_LAYERS.status,'NOT_VERIFIED');
  e.set('Gerber_InnerLayer1.G1',Buffer.from(gerber('G01X500000Y500000D03*','InnerLayer1')));e.set('Gerber_InnerLayer2.G2',Buffer.from(gerber('G01X500000Y500000D03*','InnerLayer2')));
  assert.equal(verifyGerber(e,m).GERBER_COPPER_LAYERS.status,'PASS');
  e.set('Gerber_InnerLayer3.G3',Buffer.from(gerber('G01X500000Y500000D03*')));assert.equal(verifyGerber(e,m).GERBER_COPPER_LAYERS.status,'NOT_VERIFIED');
});
test('zero drills is accepted only when native geometry proves no holes; integer drill format is explicit',()=>{
  const e=entries();e.delete('Drill_PTH_Through.DRL');assert.equal(verifyGerber(e,{...model,holes:[]}).DRILL_GEOMETRY.status,'PASS');
  e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('METRIC,LZ',';FILE_FORMAT=3:3\nMETRIC,TZ').replace('X2.000Y3.000','X2000Y3000')));
  assert.equal(verifyGerber(e,model).DRILL_GEOMETRY.status,'PASS');
  e.set('Drill_PTH_Through.DRL',Buffer.from(drill.replace('X2.000Y3.000','X2000Y3000')));assert.equal(verifyGerber(e,model).DRILL_GEOMETRY.status,'NOT_VERIFIED');
});
test('ZIP content is fully counted and checksummed; corrupt archives are not partial evidence',()=>{
  const zip=storedZip(entries());assert.equal(readManufacturingZip(zip).size,4);
  const changed=Buffer.from(zip);changed[70]^=1;assert.throws(()=>readManufacturingZip(changed),/checksum/);
  assert.throws(()=>readManufacturingZip(zip.subarray(0,-1)),/ZIP/);
});
test('file manifest accompanies content results; nonempty wrong exports never pass',t=>{
  const dir=tempDirectory(t);fs.writeFileSync(path.join(dir,'gerber.zip'),storedZip(entries()));fs.writeFileSync(path.join(dir,'bom.csv'),bom);fs.writeFileSync(path.join(dir,'pnp.csv'),pnp);fs.writeFileSync(path.join(dir,'pcb-netlist.net'),'synthetic netlist; checked separately by the bound netlist validator');
  assert.equal(verifyManufacturingFiles(dir,model).ok,true);
  fs.writeFileSync(path.join(dir,'bom.csv'),'some nonempty bytes');assert.equal(verifyManufacturingFiles(dir,model).ok,false);
});

test('manufacturing model binds actual component metadata and rejects unsupported drill shapes',()=>{
  const c={componentId:'comp',ref:'PART-A',x:200,y:200,rotationDeg:90,layerId:1,pads:[
    {x:190,y:200,w:10,h:10,hw:5,hh:5,layerId:1,padNumber:'1'},
    {x:210,y:200,w:10,h:10,hw:5,hh:5,layerId:1,padNumber:'2'}]};
  const board={components:[c],outline:{path:[0,0,'L',0,400,400,400,400,0,0,0]}};
  const pad={layerId:1,num:'1',centerX:0,centerY:10,padAngle:0,padOffsetX:0,padOffsetY:0,relativeAngle:null,plated:true,hole:null,defaultPad:{padType:'ELLIPSE',width:10,height:10}};
  const raw={docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[{type:'COMPONENT',id:'comp',body:{x:200,y:200,angle:90,layerId:1,attrs:{Designator:'PART-A',Device:'device',Footprint:'footprint'}}}]},
    {docType:'DEVICE',meta:{uuid:'device'},recs:[{type:'META',body:{attributes:{Value:'10k','Manufacturer Part':'M-TEST','Supplier Part':'C-TEST'}}}]},
    {docType:'FOOTPRINT',meta:{uuid:'footprint'},recs:[{type:'META',body:{title:'TEST_2'}},{type:'PAD',id:'p1',body:pad}]}],
    pads:[{id:'compp1',k:'PART-A:1',ref:'PART-A',num:'1',x:190,y:200,rx:190,ry:200,layer:1,hole:null}],vias:[],copperLayers:[1,2]};
  const m=manufacturingModel(raw,board);assert.equal(m.components[0].footprint,'TEST_2');assert.equal(m.components[0].centerSupported,true);assert.equal(m.components[0].x,5.08);assert.deepEqual(m.copperOccupied,{1:true,2:false});
  const offset=structuredClone(board),offsetRaw=structuredClone(raw);offset.components[0].x=180;offsetRaw.docs[0].recs[0].body.x=180;assert.equal(manufacturingModel(offsetRaw,offset).components[0].centerSupported,false);
  assert.throws(()=>manufacturingModel(raw,offset),/pose differs/);
  pad.layerId=12;raw.pads[0].through=true;raw.pads[0].layer=12;
  raw.pads[0].hole=pad.hole={diameter:12,holeType:'SLOT',length:30};assert.throws(()=>manufacturingModel(raw,board),/Unsupported pad drill/);
  raw.pads[0].hole=pad.hole={width:12,height:12,holeType:'ROUND'};assert.ok(Math.abs(manufacturingModel(raw,board).holes[0].diameter-.3048)<1e-9);
  raw.pads[0].hole.holeType='UNKNOWN';assert.throws(()=>manufacturingModel(raw,board),/Unsupported pad drill/);
  raw.pads[0].hole.holeType='ROUND';pad.padOffsetX=3;
  assert.ok(Math.abs(manufacturingModel(raw,board).holes[0].y-203*.0254)<1e-9);
  pad.padAngle=90;assert.throws(()=>manufacturingModel(raw,board),/Unsupported pad drill/);
  pad.defaultPad.padType='POLYGON';assert.throws(()=>manufacturingModel(raw,board),/independent hole-center model/);
});

function closed(id='cold'){return {ok:true,closed:true,sessionId:id,raw:{status:'closed',sessionId:id}};}
function prereqs(){return {state:{revision:3,geometryHash:'geometry',status:'PARTIAL_SAVED',bindings:{projectPath:'project'},workflow:{stage:'ROUTING',routingApproval:{approved:true}}},
  final:{ok:true,finalStatus:'PARTIAL_VERIFIED',revision:3,geometryHash:'geometry',projectPath:'project',coldSessionClose:closed(),
    coldOpenConsistent:true,countsConsistent:true,readIntegrity:{complete:true},fingerprintPrecisionMil:.0001,beforePhysicalHash:'physical',afterPhysicalHash:'physical',
    drc:{checked:true,total:0,byType:{}},unfinished:{totals:{unconnected:0},unconnectedNets:[]},notVerified:[],
    checks:Object.fromEntries(['INDEPENDENT_NETLIST','NET_TOPOLOGY_READBACK','COMPONENT_IDENTITY','PROJECT_CONSTRAINTS','ROUTING_GEOMETRY'].map(name=>[name,{status:'PASS',ok:true}]))},
  session:{sessionId:'cold',closedOk:true,closedAt:'2026-11-04'},inputsCurrent:true,filesCurrent:true,operations:[]};}
test('manufacturing gate requires current closed evidence, DRC zero, independent netlist and all required checks',()=>{
  assert.equal(manufacturingPreflight(prereqs()).ok,true);
  for(const change of [p=>p.final.revision++,p=>p.final.coldSessionClose.raw.status='closing',p=>p.session.closedAt=null,p=>p.final.drc.total=1,
    p=>p.final.checks.INDEPENDENT_NETLIST.status='NOT_RUN',p=>p.final.checks.COMPONENT_IDENTITY.status='NOT_VERIFIED',p=>p.final.checks.PROJECT_CONSTRAINTS.status='FAIL',
    p=>p.final.notVerified.push('IMPEDANCE'),p=>p.final.unfinished.totals.unconnected=1,p=>p.inputsCurrent=false,p=>p.filesCurrent=false,p=>p.state.status='RECOVERY_REQUIRED',p=>p.state.workflow.stage='LAYOUT']){
    const p=prereqs();change(p);assert.equal(manufacturingPreflight(p).ok,false);
  }
});
test('manufacturing rejects a PCB completion label without current shared acceptance evidence',()=>{
  const p=prereqs();p.final.target='pcb';p.final.finalStatus='PCB_VERIFIED';p.final.completion={eligible:true};
  const report=manufacturingPreflight(p);assert.equal(report.ok,false);
  assert.equal(report.checks.find(check=>check.rule==='PCB_COMPLETION').status,'NOT_VERIFIED');
  const legacy=prereqs();assert.equal(manufacturingPreflight(legacy).ok,true);assert.equal(legacy.final.finalStatus,'PARTIAL_VERIFIED');
});
test('manufacturing accepts current PCB completion through the shared applicable requirements',()=>{
  const p=prereqs(),bindings={...p.state.bindings,sourceHash:'a'.repeat(64),netlistSha256:'b'.repeat(64),constraintsSha256:'c'.repeat(64)};
  p.state.bindings=bindings;p.state.status='PCB_VERIFIED';
  p.state.workflow={stage:'ROUTING',reviewRequired:true,currentReview:{reviewId:'review',layoutFingerprint:'layout',bindings},
    routingApproval:{approved:true,reviewId:'review',layoutFingerprint:'layout',source:'Explicit synthetic test authorization'}};
  p.requiredQuality={schema:'pcb-required-quality/v1',ok:true,status:'PASS',inputsCurrent:true,filesCurrent:true,frozenNativeCurrent:true,checks:[{rule:'TEARDROP_GEOMETRY',status:'PASS',applicable:0}],
    resolvedContract:{ground:{mode:'pour-only',nets:[]}},routingAuthorization:{enforced:true,allowed:true},
    ...Object.fromEntries(['artifactSha256','inputSha256','contractSha256','policySha256','verifierSha256'].map((key,i)=>[key,String(i+1).repeat(64)]))};
  Object.assign(p.final,{target:'pcb',finalStatus:'PCB_VERIFIED',beforePhysicalHash:'d'.repeat(64),afterPhysicalHash:'d'.repeat(64),
    completionVerifier:completionVerifierIdentity(),requiredQuality:structuredClone(p.requiredQuality),
    steps:[{step:'close-writer',ok:true,detail:closed('writer')},{step:'cold-open',ok:true,sessionId:'cold'}]});
  p.final.checks.PROJECT_CONSTRAINTS.project={ok:true,checks:[{rule:'FIXED_OUTLINE',status:'PASS'}]};
  p.final.completion=evaluatePcbCompletion({...p,target:'pcb'});
  assert.equal(p.final.completion.eligible,true);assert.equal(manufacturingPreflight(p).ok,true);
  p.requiredQuality.verifierSha256='f'.repeat(64);assert.equal(manufacturingPreflight(p).ok,false);
});

test('new partial manufacturing receipts require the current completion validator without upgrading partial status',()=>{
  const p=prereqs();p.final.target='partial';p.final.completionVerifier=completionVerifierIdentity();p.final.completion={eligible:true,status:'PCB_VERIFIED'};
  p.final.steps=[{step:'close-writer',ok:true,detail:closed('writer')},{step:'cold-open',ok:true,sessionId:'cold'}];
  p.requiredQuality={ok:false,status:'NOT_VERIFIED',inputsCurrent:true,filesCurrent:true,frozenNativeCurrent:true};
  assert.equal(manufacturingPreflight(p).ok,true);assert.equal(p.final.finalStatus,'PARTIAL_VERIFIED');
  for(const key of ['inputsCurrent','filesCurrent','frozenNativeCurrent']){
    p.requiredQuality[key]=null;assert.equal(manufacturingPreflight(p).ok,false);p.requiredQuality[key]=true;
  }
  p.final.completionVerifier.sha256='f'.repeat(64);
  const stale=manufacturingPreflight(p);assert.equal(stale.ok,false);
  assert.equal(stale.checks.find(check=>check.rule==='CURRENT_COMPLETION_VERIFIER').status,'NOT_VERIFIED');
});
test('manufacture rejects absent current acceptance before opening any EDA session',async t=>{
  const taskId='test-manufacturing-preflight-'+process.pid,d=ensureTaskDirs(taskId),dir=tempDirectory(t),project=path.join(dir,'synthetic.eprj3');
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;assert.ok(target.startsWith(root));fs.rmSync(target,{recursive:true,force:true});});
  fs.writeFileSync(project,'synthetic');writeState(taskId,{revision:0,status:'PARTIAL_SAVED',bindings:{projectPath:project}});writeJson(path.join(d.evidenceDir,'finalize.json'),{ok:true,finalStatus:'NOT_VERIFIED'});
  const prior=process.env.PCB_WORKFLOW_OFFLINE;process.env.PCB_WORKFLOW_OFFLINE='1';
  try{const report=await manufactureTask(taskId,{task:{},paths:{},constraints:{}});assert.equal(report.ok,false);assert.equal(report.checks.PREFLIGHT.status,'NOT_VERIFIED');assert.equal(report.execution,undefined);assert.equal(report.exportDir,undefined);}
  finally{if(prior===undefined)delete process.env.PCB_WORKFLOW_OFFLINE;else process.env.PCB_WORKFLOW_OFFLINE=prior;}
});
test('native file binding rejects changed, missing and newly added engineering files',t=>{
  const dir=tempDirectory(t),project=path.join(dir,'test.eprj3');fs.writeFileSync(project,'synthetic project');
  const manifest=[{path:'test.eprj3',bytes:17,sha256:sha256(fs.readFileSync(project))}];assert.equal(currentProjectFiles(project,manifest).length,1);
  fs.writeFileSync(path.join(dir,'new.epcb2'),'synthetic PCB');assert.throws(()=>currentProjectFiles(project,manifest),/file set/);
  fs.unlinkSync(path.join(dir,'new.epcb2'));fs.writeFileSync(project,'changed');assert.throws(()=>currentProjectFiles(project,manifest),/bytes/);
});
test('manufacturing status verifies evidence and artifact bytes and never claims production readiness',t=>{
  const taskId='test-manufacturing-status-'+process.pid,d=ensureTaskDirs(taskId),dir=tempDirectory(t);
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;assert.ok(target.startsWith(root));fs.rmSync(target,{recursive:true,force:true});});
  const project=path.join(dir,'test.eprj3');fs.writeFileSync(project,'synthetic');const deliveryFiles=[{path:'test.eprj3',bytes:9,sha256:sha256(fs.readFileSync(project))}];
  const finalFile=path.join(d.evidenceDir,'finalize.json');writeJson(finalFile,{synthetic:true});
  const manifest=['gerber.zip','bom.csv','pnp.csv','pcb-netlist.net'].map(name=>{const bytes=Buffer.from('synthetic '+name);fs.writeFileSync(path.join(dir,name),bytes);return {name,bytes:bytes.length,sha256:sha256(bytes)};});
  const state={revision:1,status:'PARTIAL_SAVED',bindings:{projectPath:project}},report={ok:true,taskId,revision:1,exportId:'synthetic',projectPath:project,exportDir:dir,
    finalizeEvidence:{path:finalFile,sha256:sha256(fs.readFileSync(finalFile))},execution:{deliveryFiles,exportSessionClose:closed('export')},manifest,pendingChecks:['DFM']};
  const evidencePath=path.join(d.evidenceDir,'manufacture-synthetic.json');writeJson(evidencePath,report);writeJson(path.join(d.evidenceDir,'manufacture.json'),{...report,evidencePath});
  appendOperation(taskId,{kind:'manufacture-result',exportId:'synthetic',evidencePath,sha256:sha256(fs.readFileSync(evidencePath))});
  writeSession(taskId,{sessionId:'export',closedAt:'2026-11-04',closedOk:true});
  const status=manufacturingStatus(taskId,state,{inputsCurrent:true});assert.equal(status.status,'MANUFACTURING_FILES_VERIFIED');assert.equal(status.productionReady,false);
  const declared=manufacturingStatus(taskId,state,{inputsCurrent:true,constraints:{pcb:{boardThickness:{unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Project-specific user target'}}}});
  assert.equal(declared.status,'NOT_VERIFIED');assert.match(declared.reason,/nominal-thickness proof/);
  fs.writeFileSync(path.join(dir,'bom.csv'),'modified');assert.equal(manufacturingStatus(taskId,state,{inputsCurrent:true}).status,'NOT_VERIFIED');
});
test('export lifecycle closes on errors and only hashes after confirmed closure',async()=>{
  const board={components:[],lines:[],vias:[],pours:[],copperLayers:2,readIntegrity:{complete:true}},expectedPhysicalHash=physicalHash(board,{nativePrecision:true});
  for(const failure of [null,'export','read','close','changed']){
    const events=[];let reads=0;
    const result=await runManufacturingSession({previousSessionId:'cold',expectedPhysicalHash,open:async()=>{events.push('open');return {ok:true,sessionId:'export'};},
      read:async()=>{events.push('read');reads++;if(failure==='read')throw Error('read failure');return {ok:true,board:failure==='changed'&&reads===2?{...board,copperLayers:4}:board};},
      exportFiles:async()=>{events.push('export');return failure==='export'?{ok:false,error:'timeout',needsReconcile:true}:{ok:true,value:{ok:true}};},
      close:async()=>{events.push('close');return failure==='close'?{ok:false,closed:false}:closed('export');},
      hashFiles:async()=>{events.push('hash');return [{path:'test.eprj3',sha256:'hash'}];}});
    assert.ok(events.includes('close'));assert.equal(result.ok,failure===null);
    if(failure===null)assert.ok(events.indexOf('hash')>events.indexOf('close'));else assert.equal(events.includes('hash'),false);
    if(failure==='close')assert.equal(result.code,'RECOVERY_REQUIRED');
  }
});
test('injected official exporter selects the bound PCB, saves no project, and always writes completion',async()=>{
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor,run=new AsyncFunction('__CLI__','eda',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-manufacture.js','utf8'));
  for(const failure of [null,'bom','save','binding']){
    const events=[],receipts=[],blob=()=>new Blob(['synthetic export']);
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'other'}},{pcb:{uuid:failure==='binding'?'wrong':'bound'}}]})},
      dmt_EditorControl:{openDocument:async id=>{events.push(['open',id]);return 'tab';},activateDocument:async()=>true},
      pcb_Document:{save:async()=>{throw Error('Unexpected project save');}},
      pcb_ManufactureData:{getGerberFile:async()=>{events.push(['gerber']);return blob();},getBomFile:async()=>{if(failure==='bom')throw Error('bom failed');return blob();},getPickAndPlaceFile:async()=>blob(),getNetlistFile:async()=>blob()},
      sys_FileSystem:{saveFileToFileSystem:async(name,file)=>{events.push(['save',name]);if(name.endsWith('export-finished.json')){receipts.push(JSON.parse(await file.text()));return true;}return failure!=='save';}}};
    const result=await run({args:{exportId:'synthetic-export',exportDir:'synthetic-directory',pcbUuid:'bound'}},eda);
    assert.equal(result.ok,failure===null);assert.equal(receipts.length,1);assert.equal(receipts[0].finished,true);assert.equal(receipts[0].ok,failure===null);
    if(failure==='binding')assert.equal(events.some(e=>e[0]==='gerber'),false);else assert.deepEqual(events[0],['open','bound']);
  }
});
