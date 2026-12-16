import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {planBundleMeander,checkBundleMeander,verifyBundleMeanderPlan} from '../../02-pcb-generator/assets/runtime/interactive/bundle-meander.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {stableStringify,sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const clone=structuredClone;
const wire=(net,x1,y1,x2,y2,id,layerId=1)=>({id,net,x1,y1,x2,y2,layerId,widthMil:6});
function fixture(count=3){
 const components=[],lines=[],pads=[],nets=[],records=[];
 function endpoint(ref,net,x,y){
  const pad={padNumber:'1',net,x,y,w:16,h:16,hw:8,hh:8,shape:'ELLIPSE',rotationDeg:0,layerId:1,through:false};
  components.push({componentId:ref,ref,x,y,rotationDeg:0,layerId:1,pads:[pad]});
  pads.push({id:ref+'-pad',k:ref+':1',ref,num:'1',net,x,y,rx:x,ry:y,hw:8,hh:8,shape:'ELLIPSE',ang:0,layer:1,through:false});
  records.push({type:'COMPONENT',id:ref,body:{x,y,angle:0,layerId:1,attrs:{Designator:ref,Footprint:'round-endpoint'}}});
 }
 for(let i=0;i<count;i++){
  const net='BUS_'+String.fromCharCode(67+i),ref='LEFT_'+i,end='RIGHT_'+i,y=200+i*100,x=100+i*40;
  endpoint(ref,net,x,y);endpoint(end,net,1000,y);nets.push({name:net,pins:[ref+'.1',end+'.1']});
  lines.push(wire(net,x,y,1000,y,'old-'+i));
 }
 endpoint('KEEP_LEFT','OTHER_BUS',1100,700);endpoint('KEEP_RIGHT','OTHER_BUS',1250,700);
 nets.push({name:'OTHER_BUS',pins:['KEEP_LEFT.1','KEEP_RIGHT.1']});lines.push(wire('OTHER_BUS',1100,700,1250,700,'protected-line'));
 const path=[0,0,'L',1400,0,1400,1000,0,1000,0,0];
 const board={project:{pcbUuid:'synthetic-bundle'},readIntegrity:{complete:true},copperLayers:2,
  outline:{path,bbox:{x0:0,y0:0,x1:1400,y1:1000}},components,lines,vias:[],pours:[],solidFills:[],
  nativeHoleRules:{supported:true,holeClearanceMil:6},
  nativeViaRules:{supported:true,diameterMinMil:20,diameterMaxMil:40,holeMinMil:12,holeMaxMil:20}};
 const raw={ok:true,invalid:[],tears:[],unsupportedCopper:[],pads,lines:[],vias:[],footprintVias:[],solidFills:[],pours:[],copperLayers:[1,2],
  docs:[{docType:'FOOTPRINT',meta:{uuid:'round-endpoint'},recs:[{type:'PAD',id:'endpoint',body:{num:'1',layerId:1,centerX:0,centerY:0,padAngle:0,
   padOffsetX:0,padOffsetY:0,hole:null,plated:true,defaultPad:{padType:'ELLIPSE',width:16,height:16}}}]},
   {docType:'PCB',meta:{uuid:'synthetic-bundle'},recs:[...records,{type:'POLY',id:'edge',body:{layerId:11,path}}]}]};
 const circuit={nets,pcb:{layers:2,signalWidthMil:6,clearanceMil:6,edgeClearanceMil:6,groundNets:[],gndByPour:false}};
 const request={schema:'pcb-bundle-meander-request/v1',unit:'mil',kind:'single-ended-bus',binding:null,
  target:{lengthMil:1100,toleranceMil:.002,maxSpreadMil:.002},
  channels:[{id:'open-channel',axis:'x',direction:1,layerId:1,bounds:{x0:75,y0:175,x1:1030,y1:490},
   baselineMil:200,lanePitchMil:100,startMil:300,pitchMil:80,cellWidthMil:64,bevelMil:8,
   minAmplitudeMil:24,maxAmplitudeMil:45,amplitudeSign:1,maxWaves:8,selfGapMil:10}],
  routes:nets.slice(0,count).map((n,i)=>({net:n.name,source:{ref:'LEFT_'+i,padNumber:'1'},target:{ref:'RIGHT_'+i,padNumber:'1'},channelId:'open-channel',laneIndex:i})),
  protection:{nets:['OTHER_BUS'],lineIds:['protected-line'],viaIds:[],componentRefs:['KEEP_LEFT','KEEP_RIGHT']},
  searchBudget:{maxDurationMs:10000}};
 const f={board,raw,circuit,request};rebind(f);return f;
}
function rebind(f){
 f.raw.lines=f.board.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil}));
 f.raw.vias=f.board.vias.map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}));
 const pcb=f.raw.docs.find(d=>d.docType==='PCB');pcb.recs=pcb.recs.filter(r=>!['LINE','VIA'].includes(r.type));
 pcb.recs.push(...f.raw.lines.map(l=>({type:'LINE',id:l.id,body:{netName:l.net,layerId:l.layer,startX:l.x1,startY:l.y1,endX:l.x2,endY:l.y2,width:l.w}})),
  ...f.raw.vias.map(v=>({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:v.diameter,holeDiameter:v.holeDiameter}})));
 f.binding={taskId:'renamed-bundle-test',revision:7,geometryHash:geometryHash(f.board)};f.request.binding=clone(f.binding);
}
function oldPath(f,net,points){
 f.board.lines=f.board.lines.filter(l=>l.net!==net);
 f.board.lines.push(...points.slice(1).map((p,i)=>wire(net,...points[i],...p,net+'-old-'+i)));rebind(f);
}
function serialFixture(cycle=false){
 const f=fixture(2),c=f.request.channels[0];
 Object.assign(c,{maxWaves:1,minAmplitudeMil:60,maxAmplitudeMil:100});c.bounds.y1=430;f.request.target.lengthMil=1020;
 oldPath(f,'BUS_D',[[140,300],[210,300],[270,240],[440,240],[500,300],
  ...(cycle?[[520,300],[620,400],[880,400],[980,300]]:[]),[1000,300]]);
 if(cycle)oldPath(f,'BUS_C',[[100,200],[600,200],[680,280],[680,320],[700,340],[780,340],[800,320],[800,280],[880,200],[1000,200]]);
 return f;
}
function viaFixture(){
 const f=fixture(2),c=f.request.channels[0];c.layerId=2;c.baselineMil+=20;c.bounds.y0=195;
 for(const r of f.request.routes){
  const a=f.board.components.find(c=>c.ref===r.source.ref).pads[0],z=f.board.components.find(c=>c.ref===r.target.ref).pads[0];
  const entry={id:r.net+'-entry',net:r.net,x:a.x+20,y:a.y+20,diameterMil:20,holeMil:12},
   exit={...entry,id:r.net+'-exit',x:z.x-20};
  f.board.vias.push(entry,exit);r.entry={viaId:entry.id};r.exit={viaId:exit.id};
  f.board.lines=f.board.lines.filter(l=>l.net!==r.net);
  f.board.lines.push(wire(r.net,a.x,a.y,entry.x,entry.y,r.net+'-lead'),
   wire(r.net,entry.x,entry.y,exit.x,exit.y,r.net+'-main',2),wire(r.net,exit.x,exit.y,z.x,z.y,r.net+'-tail'));
 }
 f.request.protection.viaIds=f.board.vias.map(v=>v.id);rebind(f);return f;
}
function transform(f,mode){
 const world=([x,y])=>mode==='transpose'?[y,x]:mode==='reverse'?[1400-x,y]:[y,1400-x];
 for(const c of f.board.components){[c.x,c.y]=world([c.x,c.y]);for(const p of c.pads)[p.x,p.y]=world([p.x,p.y]);}
 for(const p of f.raw.pads){[p.x,p.y]=world([p.x,p.y]);[p.rx,p.ry]=[p.x,p.y];}
 for(const l of f.board.lines){[l.x1,l.y1]=world([l.x1,l.y1]);[l.x2,l.y2]=world([l.x2,l.y2]);}
 const pcb=f.raw.docs.find(d=>d.docType==='PCB');
 for(const r of pcb.recs.filter(r=>r.type==='COMPONENT'))[r.body.x,r.body.y]=world([r.body.x,r.body.y]);
 const c=f.request.channels[0],b=c.bounds,corners=[[b.x0,b.y0],[b.x1,b.y0],[b.x1,b.y1],[b.x0,b.y1]].map(world);
 c.bounds={x0:Math.min(...corners.map(p=>p[0])),y0:Math.min(...corners.map(p=>p[1])),x1:Math.max(...corners.map(p=>p[0])),y1:Math.max(...corners.map(p=>p[1]))};
 c.axis=mode==='reverse'?'x':'y';if(mode!=='transpose'){c.direction=-1;c.startMil=1400-c.startMil;}
 const [w,h]=mode==='reverse'?[1400,1000]:[1000,1400],path=[0,0,'L',w,0,w,h,0,h,0,0];
 f.board.outline={path,bbox:{x0:0,y0:0,x1:w,y1:h}};pcb.recs.find(r=>r.type==='POLY').body.path=path;rebind(f);return f;
}

test('generic bundle derives endpoint lengths and uniform motifs without changing input geometry',()=>{
 const f=fixture(),before=stableStringify(f),p=planBundleMeander(f);
 assert.equal(p.ok,true,JSON.stringify(p));assert.equal(stableStringify(f),before);
 assert.equal(p.selected.length,3);assert.ok(p.final.spreadMil<=.002);assert.equal(p.final.protectedUnchanged,true);
 assert.ok(p.selected.every(r=>Math.abs(r.afterMil-1100)<=.002&&r.afterMil>r.beforeMil));
 assert.ok(new Set(p.selected.map(r=>r.motif.count+':'+r.motif.amplitudeMil)).size>1);
 assert.ok(p.selected.every(r=>r.motif.pitchMil===80&&r.motif.bevelMil===8));
 assert.equal(p.execution.nativeAuthorization,'NOT_GRANTED');assert.equal(p.scope,'OFFLINE_GEOMETRY_ONLY');
 assert.equal(verifyBundleMeanderPlan({...f,plan:JSON.parse(JSON.stringify(p))}).ok,true);
 assert.equal(checkBundleMeander({...f,routes:p.selected}).ok,true);
});

test('final bundle and serial order are independently checked with old tracks still present',()=>{
 const f=serialFixture(),p=planBundleMeander(f);assert.equal(p.ok,true,JSON.stringify(p));
 assert.deepEqual(p.execution.serialOrder,['BUS_D','BUS_C']);
 const wrong=checkBundleMeander({...f,routes:p.selected,serialOrder:['BUS_C','BUS_D']});
 assert.equal(wrong.final.ok,true);assert.equal(wrong.ok,false);assert.equal(wrong.code,'EXECUTION_ORDER_BLOCKED');
 assert.equal(wrong.orderFailure.failedStep,'BUS_C');
 assert.equal(verifyBundleMeanderPlan({...f,plan:p}).ok,true);
});

test('a legal final picture without a safe sequential replacement is not executable',()=>{
 const f=serialFixture(true),p=planBundleMeander(f);
 assert.equal(p.final?.ok,true,JSON.stringify(p));assert.equal(p.ok,false);assert.equal(p.code,'FINAL_LEGAL_NO_SERIAL_ORDER');
 assert.deepEqual(p.execution.serialOrder,[]);assert.equal(p.execution.nativeAuthorization,'NOT_GRANTED');
});

test('individually fitting routes are not accepted when the bundle conflicts',()=>{
 const f=fixture(2);f.request.channels[0].lanePitchMil=20;
 const p=planBundleMeander(f);assert.equal(p.ok,false);assert.equal(p.code,'NO_CHECKED_BUNDLE');
 assert.ok(Object.values(p.stats.candidateCounts).every(n=>n>0),JSON.stringify(p));
});

test('unselected copper is an obstacle even without an explicit protection list',()=>{
 const f=fixture(2);delete f.request.protection;
 f.board.lines.push(wire('OTHER_BUS',350,180,350,275,'obstacle'));rebind(f);
 const p=planBundleMeander(f);assert.equal(p.ok,false);assert.equal(p.code,'NO_CHECKED_ROUTE');
 assert.ok(p.missing.includes('BUS_C'));
 assert.ok(p.failures[0].failures.some(c=>c.failures.some(c=>c.rule==='COPPER_CLEARANCE')));
});

test('shared guards reject route geometry outside its channel, and finite search is explicit',()=>{
 const f=fixture(2);f.request.channels[0].bounds.x1=800;
 assert.equal(planBundleMeander(f).code,'NO_CHECKED_ROUTE');
 const limited=fixture(2);limited.request.searchBudget.maxDurationMs=1;
 assert.equal(planBundleMeander(limited).code,'SEARCH_BUDGET_EXHAUSTED');
 const order=serialFixture();order.request.searchBudget.maxOrderStates=1;
 assert.equal(planBundleMeander(order).code,'SEARCH_BUDGET_EXHAUSTED');
});

for(const [name,mutate] of [
 ['stale revision',f=>f.request.binding.revision++],['stale geometry',f=>f.request.binding.geometryHash='stale'],
 ['native drift',f=>f.raw.lines[0].x1++],['wrong endpoint',f=>f.request.routes[0].source.padNumber='2'],
 ['protected selected net',f=>f.request.protection.nets.push('BUS_C')],
 ['protected selected line',f=>f.request.protection.lineIds.push('old-0')],
 ['absent protected via',f=>f.request.protection.viaIds.push('absent')],
 ['duplicate lane',f=>f.request.routes[1].laneIndex=0],['unknown channel',f=>f.request.routes[0].channelId='missing'],
 ['reserved plane',f=>f.circuit.pcb.planeLayers=[1]],['locked old copper',f=>f.board.lines[0].locked=true],
 ['differential signal',f=>f.circuit.pcb.differentialPairs=[{positive:'BUS_C',negative:'BUS_D'}]],
 ['unsupported copper',f=>f.board.unsupportedCopper=[{type:'ARC'}]],['unknown budget',f=>f.request.searchBudget.unbounded=true],
 ['invalid budget',f=>f.request.searchBudget.maxCombinations=Infinity],['wrong units',f=>f.request.unit='mm'],
 ['via without endpoint access',f=>{f.board.vias.push({id:'dangling',net:'BUS_C',x:1300,y:900,diameterMil:20,holeMil:12});rebind(f);}],
])test('bundle request rejects '+name,()=>{const f=fixture(2);mutate(f);assert.throws(()=>planBundleMeander(f));});

test('custom candidates cannot alter endpoint identity, width, removal scope, vias or motif',()=>{
 const f=fixture(2),p=planBundleMeander(f);assert.equal(p.ok,true);
 for(const mutate of [r=>r[0].source='OTHER:1',r=>r[0].replaceLineIds.push('protected-line'),r=>r[0].retainedViaIds.push('not-retained'),
  r=>r[0].segments[0].widthMil=5,r=>r[0].wavePoints[0][0]++,r=>r[0].motif.amplitudeMil=1,
  r=>r[0].motif.count=0,r=>r[0].segments.push(clone(r[0].segments[0])),r=>r[0].afterMil++]){
  const routes=clone(p.selected);mutate(routes);assert.throws(()=>checkBundleMeander({...f,routes}));
 }
});

test('plan verification recomputes supplied order and proofs, not just a copied success flag',()=>{
 const f=serialFixture(),p=planBundleMeander(f);assert.equal(p.ok,true);
 for(const mutate of [p=>p.execution.serialOrder.reverse(),p=>p.execution.steps[0].virtualAfterGeometryHash='forged',
  p=>p.final.protectedUnchanged=false,p=>p.protection.allExistingVias=false,p=>p.alignment[0].bevelMil=3]){
  const bad=clone(p);mutate(bad);const {planSha256,...body}=bad;bad.planSha256=sha256(stableStringify(body));
  assert.throws(()=>verifyBundleMeanderPlan({...f,plan:bad}));
 }
 const drift=clone(f);drift.board.lines.at(-1).y1++;assert.throws(()=>verifyBundleMeanderPlan({...drift,plan:p}));
});

for(const mode of ['transpose','reverse','rotated-reverse'])test('bundle supports '+mode+' channels and renamed endpoints',()=>{
 const f=transform(fixture(2),mode),p=planBundleMeander(f);assert.equal(p.ok,true,JSON.stringify(p));
 assert.equal(p.final.protectedUnchanged,true);assert.ok(p.final.spreadMil<=.002);
 assert.equal(verifyBundleMeanderPlan({...f,plan:p}).ok,true);
});

test('existing vias and cross-layer endpoint leads are preserved and checked',()=>{
 const f=viaFixture(),before=stableStringify(f),p=planBundleMeander(f);assert.equal(p.ok,true,JSON.stringify(p));
 assert.equal(stableStringify(f),before);assert.ok(p.selected.every(r=>r.retainedViaIds.length===2&&r.layerId===2));
 assert.equal(p.protection.allExistingVias,true);assert.equal(verifyBundleMeanderPlan({...f,plan:p}).ok,true);
 const bad=clone(f);bad.board.vias[0].holeMil=10;rebind(bad);assert.equal(planBundleMeander(bad).ok,false);
 const missing=clone(f);delete missing.request.routes[0].entry;assert.throws(()=>planBundleMeander(missing));
});

test('negative-amplitude and zero-wave routes use the same measured terminal check',()=>{
 const f=fixture(2);f.request.channels[0].amplitudeSign=-1;f.request.channels[0].bounds.y0=100;
 assert.equal(planBundleMeander(f).ok,true);
 const zero=fixture(2);zero.request.target.lengthMil=900;const p=planBundleMeander(zero);assert.equal(p.ok,true,JSON.stringify(p));
 assert.equal(p.selected[0].motif.count,0);assert.equal(p.selected[0].motif.amplitudeMil,0);
 assert.equal(verifyBundleMeanderPlan({...zero,plan:p}).ok,true);
 const bad=clone(p.selected);bad[0].motif.amplitudeMil=25;assert.throws(()=>checkBundleMeander({...zero,routes:bad}));
});

test('planner shortens old detours before compensating and will not invent a negative delay',()=>{
 const f=serialFixture(true),p=planBundleMeander(f);assert.ok(p.selected.some(r=>r.afterMil<r.beforeMil));
 const short=fixture(2);short.request.target.lengthMil=700;assert.equal(planBundleMeander(short).code,'NO_CHECKED_ROUTE');
 const gap=fixture(2);gap.request.channels[0].selfGapMil=40;const g=planBundleMeander(gap);
 assert.equal(g.ok,false);assert.equal(g.code,'NO_CHECKED_ROUTE');
});

test('stale bindings include constraints, native source and fine copper geometry',()=>{
 const f=fixture(2),p=planBundleMeander(f);assert.equal(p.ok,true);
 for(const change of [x=>x.binding.revision++,x=>x.circuit.pcb.clearanceMil=7,
  x=>x.raw.docs[0].meta.displayColour='changed',x=>x.board.lines.at(-1).x1+=.001,
  x=>x.request.target.lengthMil++]){const g=clone(f);change(g);assert.throws(()=>verifyBundleMeanderPlan({...g,plan:p}));}
 const duplicate=fixture(2);duplicate.board.lines[1].id=duplicate.board.lines[0].id;rebind(duplicate);
 assert.throws(()=>planBundleMeander(duplicate));
});

test('offline CLI writes new evidence, verifies it, and never overwrites inputs or old plans',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bundle-cli-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const f=serialFixture(),context=path.join(dir,'context.json'),request=path.join(dir,'request.json'),out=path.join(dir,'plan.json'),checked=path.join(dir,'checked.json');
 fs.writeFileSync(context,JSON.stringify({schema:'pcb-bundle-meander-context/v1',board:f.board,raw:f.raw,circuit:f.circuit,binding:f.binding}));
 fs.writeFileSync(request,JSON.stringify(f.request));
 const before=[context,request].map(file=>sha256(fs.readFileSync(file))),cli='02-pcb-generator/scripts/plan-bundle-meander.mjs';
 const run=args=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:30000});
 const r=run(['--context',context,'--request',request,'--output',out]);assert.equal(r.status,0,r.stderr||r.stdout);
 const original=sha256(fs.readFileSync(out));assert.deepEqual(JSON.parse(r.stdout).serialOrder,['BUS_D','BUS_C']);
 const v=run(['--context',context,'--check-plan',out,'--output',checked]);assert.equal(v.status,0,v.stderr||v.stdout);
 for(const target of [out,context,request]){const bad=run(['--context',context,'--request',request,'--output',target]);assert.equal(bad.status,1);}
 assert.equal(sha256(fs.readFileSync(out)),original);assert.deepEqual([context,request].map(file=>sha256(fs.readFileSync(file))),before);
 const native=run(['--context',context,'--request',request,'--output',path.join(dir,'not-a-board.epcb2')]);assert.equal(native.status,1);
 assert.equal(fs.existsSync(path.join(dir,'not-a-board.epcb2')),false);
 const args=run(['--context',context,'--output',path.join(dir,'missing.json')]);assert.equal(args.status,1);
 const blocked=serialFixture(true);fs.writeFileSync(context,JSON.stringify({schema:'pcb-bundle-meander-context/v1',...blocked}));
 fs.writeFileSync(request,JSON.stringify(blocked.request));
 const noOrder=run(['--context',context,'--request',request,'--output',path.join(dir,'blocked.json')]);
 assert.equal(noOrder.status,2,noOrder.stderr||noOrder.stdout);assert.equal(JSON.parse(noOrder.stdout).code,'FINAL_LEGAL_NO_SERIAL_ORDER');
});

test('task adapter has no implicit historic task and shared planner contains no board-specific endpoints',()=>{
 const file='tasks/agent/fpga-21-layout-20261203a/u1-u3-equal-bundle-20261207.mjs',env={...process.env};delete env.FPGA_FULL_TASK;
 const r=spawnSync(process.execPath,[file],{env,encoding:'utf8',timeout:30000});assert.equal(r.status,1);assert.match(r.stderr,/Explicit --task/);
 const shared=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/bundle-meander.mjs','utf8');
 assert.doesNotMatch(shared,/\b(?:SD5|SD7|SLDQ|SWE|U1|U3)\b|10636\.175|9171\.275/);
});

test('legacy native writers explicitly refuse offline bundle plans before transport or queue evidence',()=>{
 const root='tasks/agent/fpga-21-layout-20261203a/';
 for(const name of ['serpentine-execute-adopted-20261204.mjs','fullroute-replace-selected.mjs','fullroute-execute.mjs']){
  const source=fs.readFileSync(root+name,'utf8'),gate=source.indexOf("schema!=='pcb-bundle-meander-plan/v1'");
  assert.ok(gate>0,name);assert.ok(gate<source.indexOf('await openOfficialCliTransport()'),name);
  assert.ok(gate<source.indexOf('writeEvidence(id,'),name);
 }
});
