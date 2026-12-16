import test from 'node:test';
import assert from 'node:assert/strict';
import {createLayoutRegularityContext,measureFunctionalRow,regularityPlacementSamples,layoutRegularityPolicy,assessRegularityPlacement,functionalRowTemplates,assessFunctionalGroup,auditFunctionalRegularity,visualEndpointReview} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-regularity.mjs';
import {moveApiPads,apiPlacementNode,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {previewPlacementRows} from '../../02-pcb-generator/assets/runtime/interactive/placement-rows.mjs';
import {placementCandidates} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {buildRules,checkPlacement} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {validateSuggestRequest} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';

const part=(ref,x,y,signal,w=40,h=20)=>({ref,componentId:'id-'+ref,x,y,rotationDeg:0,layerId:1,
  nativeEnvelope:{x0:x-w/2,x1:x+w/2,y0:y-h/2,y1:y+h/2},
  pads:[{padNumber:'a',x:x-w/4,y,net:signal,w:8,h:8,layerId:1},{padNumber:'b',x:x+w/4,y,net:'0V',w:8,h:8,layerId:1}]});
const fixture=()=>{
  const a=part('alpha',200,200,'first'),b=part('beta',280,235,'second'),d=part('gamma',350,185,'third',60,30);
  const board={components:[a,b,d],outline:{bbox:{x0:0,y0:0,x1:900,y1:700}},lines:[],vias:[],pours:[],solidFills:[]};
  const circuit={components:board.components.map(c=>({ref:c.ref,role:'resistor'})),pcb:{componentGapMil:10,edgeClearanceMil:10,groundNets:['0V'],layoutRegularity:{groups:[{id:'local-control',refs:['alpha','beta','gamma'],reason:'Source control group; actual separate terminals',axis:'x'}]}}};
  return {board,circuit,rules:buildRules(circuit)};
};
test('whole functional group gets row/column proposals rather than radial proximity only',()=>{
  const f=fixture(),ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),g=ctx.groups[0];
  assert.ok(measureFunctionalRow(ctx,g).baselineErrorMil>20);
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:96});
  assert.ok(out.candidates.length>0,JSON.stringify(out));
  const c=out.candidates[0];assert.equal(c.after.row.baselineErrorMil,0);assert.ok(c.improvementMil>0);
  assert.ok(c.after.row.gapsMil.every(g=>g>=ctx.preferredGapMil-.001));
  assert.ok(['OFFLINE_PREVIEW_ONLY','BUDGET_EXHAUSTED_NOT_VERIFIED'].includes(out.status));
  assert.equal(out.budget.exhausted,out.budget.available>out.budget.considered);
});
test('mixed footprints align complete envelopes and use equal edge gaps',()=>{
  const f=fixture();f.circuit.pcb.layoutRegularity.groups[0].baseline='min';
  const c=previewPlacementRows(f.board,f.circuit,f.rules).candidates[0];assert.ok(c);
  assert.ok(c.after.row.baselineErrorMil<.001);assert.ok(c.after.row.gapSpreadMil<.001);
});
test('shared rails alone produce no automatic functional group; ambiguous owner stays pending',()=>{
  const f=fixture();delete f.circuit.pcb.layoutRegularity;
  for(const c of f.board.components)c.pads[0].net='3V3';
  f.circuit.pcb.powerNets=['3V3'];
  assert.equal(createLayoutRegularityContext(f.board,f.circuit).groups.length,0);
  const owner=part('host',250,400,'same');owner.pads.push({padNumber:'c',net:'other',x:250,y:420,w:8,h:8,layerId:1});
  f.board.components.push(owner,{...owner,ref:'host2',componentId:'host2',x:600});
  f.board.components[0].pads[0].net='same';
  const ctx=createLayoutRegularityContext(f.board,f.circuit);
  assert.ok(ctx.unresolved.some(r=>r.ref==='alpha'&&r.reason==='AMBIGUOUS_SIGNAL_OWNER'));
});
test('unique non-rail topology discovers rows without a per-board coordinate table',()=>{
  const f=fixture();delete f.circuit.pcb.layoutRegularity;
  const owner={ref:'controller',componentId:'host',x:250,y:400,layerId:1,rotationDeg:0,pads:['first','second','third','other'].map((net,i)=>({padNumber:String(i),net,x:220+i*20,y:390,w:8,h:8,layerId:1}))};
  f.board.components.push(owner);f.circuit.components.push({ref:'controller',role:'ic'});
  const ctx=createLayoutRegularityContext(f.board,f.circuit);
  assert.ok(ctx.groups.some(g=>g.basis==='NON_RAIL_TOPOLOGY'&&g.refs.length===3));
});
test('critical bypass cannot be rearranged for looks without real endpoint limits',()=>{
  const f=fixture();f.circuit.components=f.circuit.components.map(c=>({...c,role:undefined}));
  for(const c of f.board.components)c.pads[0].net='3V3';
  f.circuit.pcb.powerNets=['3V3'];
  const ctx=createLayoutRegularityContext(f.board,f.circuit);
  assert.equal(ctx.groups.length,0);assert.ok(ctx.unresolved.some(r=>r.reason==='CRITICAL_SERVICE_LIMIT_REQUIRED'));
});
test('mechanical lock and attached copper reject whole group proposals',()=>{
  const f=fixture();f.board.components[0].locked=true;
  const out=previewPlacementRows(f.board,f.circuit,f.rules);assert.equal(out.candidates.length,0);
  assert.ok(out.rejectedSample.some(r=>r.failed?.some(c=>c.rule==='LOCKED_OBJECT')));
  delete f.board.components[0].locked;f.board.lines.push({id:'wire',net:'first',x1:190,y1:200,x2:120,y2:200,widthMil:8,layerId:1});
  assert.equal(previewPlacementRows(f.board,f.circuit,f.rules).candidates.length,0);
});
test('group preview cannot bypass the native project validator',()=>{
  const f=fixture();f.rules.projectPlacementRequired=true;
  const noProof=previewPlacementRows(f.board,f.circuit,f.rules);assert.equal(noProof.candidates.length,0);assert.ok(noProof.pending.length);
  const refused=previewPlacementRows(f.board,f.circuit,f.rules,{validateFinal:()=>({ok:false,reason:'critical loop limit'})});
  assert.equal(refused.candidates.length,0);assert.ok(refused.rejectedSample.some(r=>r.reason==='PROJECT_PLACEMENT'));
});
test('finite budget never reports exhausted search as verified',()=>{
  const f=fixture(),out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:1});
  assert.equal(out.budget.considered,1);assert.equal(out.status,'BUDGET_EXHAUSTED_NOT_VERIFIED');
});
test('geometry, pose, metadata and policy changes invalidate cached analysis',()=>{
  const f=fixture(),a=createLayoutRegularityContext(f.board,f.circuit);
  assert.equal(createLayoutRegularityContext(f.board,f.circuit).cache.status,'HIT');
  f.board.components[0].pads[0].net='renamed';const b=createLayoutRegularityContext(f.board,f.circuit);assert.notEqual(a.key,b.key);
  f.circuit.pcb.layoutRegularity.preferredGapMil=45;assert.notEqual(b.key,createLayoutRegularityContext(f.board,f.circuit).key);
  f.board.components[0].nativeEnvelope.x0--;assert.notEqual(b.key,createLayoutRegularityContext(f.board,f.circuit).key);
});
test('single candidates include exact baselines, and custom guard returns the same soft measures',()=>{
  const f=fixture(),target=f.board.components[1],ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules);
  const samples=regularityPlacementSamples(ctx,target,[0,90]);assert.ok(samples.length);assert.ok(samples.length<=96);
  const sample=samples[0],guard=checkPlacement(f.board,target,sample,{...f.rules,regularityCircuit:f.circuit});
  const soft=guard.checks.find(c=>c.rule==='FUNCTIONAL_ROW_AND_SPACING');
  assert.equal(soft.costMil,assessRegularityPlacement(ctx,target,sample).costMil);
  const candidates=placementCandidates(f.board,target,f.rules,{circuit:f.circuit,rings:1,gridMil:50,count:10,orientations:[0]});
  assert.ok(candidates.arrangement.groups.length);assert.ok(candidates.candidates.every(c=>Number.isFinite(c.soft.regularity.costMil)));
});
test('input validation rejects unknown refs, malformed policy and unsafe row request fields',()=>{
  const f=fixture();assert.throws(()=>layoutRegularityPolicy({layoutRegularity:{preferredGapMil:NaN}}));
  assert.throws(()=>layoutRegularityPolicy({layoutRegularity:{groups:[{id:'x',refs:['a','a'],reason:'test'}]}}));
  f.circuit.pcb.layoutRegularity.groups[0].refs[0]='missing';assert.throws(()=>createLayoutRegularityContext(f.board,f.circuit));
  validateSuggestRequest({kind:'placement_rows',count:3,maxCandidates:48});
  assert.throws(()=>validateSuggestRequest({kind:'placement_rows',ref:'alpha'}));
  assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'alpha',maxCandidates:32}));
});
test('unknown geometry is advisory while malformed declared rules remain a project failure',()=>{
  const circuit={components:[],nets:[],pcb:{layers:2,outline:[0,0,'L',900,0,900,700,0,700,0,0]}};
  const raw={pads:[],lines:[],vias:[],pours:[],docs:[]};
  const out=verifyProjectConstraints(raw,circuit);
  assert.ok(out.diagnostics.some(c=>c.rule==='FUNCTIONAL_ROW_AND_SPACING'&&c.status==='NOT_VERIFIED'));
  circuit.pcb.layoutRegularity={preferredGapMil:-1};
  assert.ok(verifyProjectConstraints(raw,circuit).checks.some(c=>c.rule==='LAYOUT_REGULARITY_INPUT'&&c.status==='NOT_VERIFIED'));
});
test('same IC on the same side does not combine distant functional modules',()=>{
  const f=fixture();delete f.circuit.pcb.layoutRegularity;
  const host={ref:'core',componentId:'core',x:450,y:600,rotationDeg:0,layerId:1,pads:['first','second','third','far'].map((net,i)=>({padNumber:String(i),net,x:400+i*20,y:590,w:8,h:8,layerId:1}))};
  f.board.components.push(host,part('remote',800,100,'far'));
  f.circuit.components.push({ref:'core',role:'ic'},{ref:'remote',role:'resistor'});
  const groups=createLayoutRegularityContext(f.board,f.circuit).groups;
  assert.ok(groups.some(g=>g.refs.includes('alpha')));assert.ok(groups.every(g=>!g.refs.includes('remote')));
});
test('dense unrelated neighbor contributes a soft spacing penalty even without row membership',()=>{
  const f=fixture();delete f.circuit.pcb.layoutRegularity;
  f.board.components[1]=part('beta',245,200,'second');
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),c=f.board.components[0];
  const now=assessRegularityPlacement(ctx,c,{x:200,y:200});
  const relaxed=assessRegularityPlacement(ctx,c,{x:180,y:200});
  assert.ok(now.crowdingCostMil>relaxed.crowdingCostMil);
  assert.equal(checkPlacement(f.board,c,{x:200,y:200},f.rules).ok,false,'soft comfort spacing never relaxes the hard minimum');
});
test('project fixed references stay protected when coordinate-source callback is absent',()=>{
  const f=fixture();f.circuit.pcb.lockedRefs=['alpha','beta','gamma'];
  const out=previewPlacementRows(f.board,f.circuit,f.rules);assert.equal(out.candidates.length,0);
  assert.ok(out.rejectedSample.some(r=>r.reason==='LOCKED_OBJECT'));
});
test('non-ground pad distance is required before a critical local pair may be aligned',()=>{
  const f=fixture();f.circuit.components=f.circuit.components.map(c=>({...c,role:undefined}));
  for(const c of f.board.components)c.pads[0].net='3V3';f.circuit.pcb.powerNets=['3V3'];
  const anchor={ref:'supply',componentId:'supply',x:450,y:500,pads:[{padNumber:'power',net:'3V3',x:450,y:500,w:10,h:10,layerId:1},{padNumber:'return',net:'0V',x:450,y:520,w:10,h:10,layerId:1},{padNumber:'extra',net:'signal',x:470,y:500,w:10,h:10,layerId:1}]};
  f.board.components.push(anchor);
  f.circuit.pcb.layoutServices=[{id:'local-bypass',role:'power-bypass',anchor:'supply',members:['supply','alpha','beta'],reason:'Declared actual supply pad identity',links:[{from:'alpha.b',to:'supply.return',maxDistanceMil:500},{from:'beta.b',to:'supply.return',maxDistanceMil:500}]}];
  assert.equal(createLayoutRegularityContext(f.board,f.circuit).groups.length,0,'a ground-only link is not an ownership bound');
  f.circuit.pcb.layoutServices[0].links=[{from:'alpha.a',to:'supply.power',maxDistanceMil:500},{from:'beta.a',to:'supply.power',maxDistanceMil:500}];
  assert.ok(createLayoutRegularityContext(f.board,f.circuit).groups.length);
});

test('a pair already on a baseline still gets a compactness improvement',()=>{
  const f=fixture();f.board.components=f.board.components.slice(0,2);f.board.components[1]=part('beta',400,200,'second');
  f.circuit.pcb.layoutRegularity.groups[0].refs=['alpha','beta'];
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),row=measureFunctionalRow(ctx,ctx.groups[0]);
  assert.equal(row.baselineErrorMil,0);assert.equal(row.gapSpreadMil,0);assert.ok(row.compactnessCostMil>100);
  const out=previewPlacementRows(f.board,f.circuit,f.rules);
  assert.ok(out.candidates.some(c=>c.after.row.compactnessCostMil<.001));
});

test('mixed orientations can share an actual pad axis without changing pad identity or nets',()=>{
  const f=fixture(),b=f.board.components[1],n=apiPlacementNode(b);
  b.pads=moveApiPads(b,{x:b.x,y:b.y,rotationDeg:90});b.rotationDeg=90;b.nativeEnvelope=geometryBox(n.geometry,{...n,rotation:90});
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),templates=functionalRowTemplates(ctx,ctx.groups[0]);
  const aligned=templates.find(t=>t.orientation==='longitudinal');assert.ok(aligned);
  for(const ref of ctx.groups[0].refs){
    const c=ctx.by.get(ref),p=aligned.poses[ref],pads=moveApiPads(c,{x:p.x,y:p.y,rotationDeg:p.rotation});
    assert.ok(Math.abs(pads[0].y-pads[1].y)<.0001);
    assert.deepEqual(pads.map(p=>[p.padNumber,p.net]),c.pads.map(p=>[p.padNumber,p.net]));
  }
  assert.ok(previewPlacementRows(f.board,f.circuit,f.rules).candidates.length);
});

test('compact row can move into local free space when its original centre is obstructed',()=>{
  const f=fixture();f.board.components=f.board.components.slice(0,2);f.board.components[1]=part('beta',360,200,'second');
  f.circuit.pcb.layoutRegularity.groups[0].refs=['alpha','beta'];f.circuit.pcb.layoutRegularity.maxDisplacementMil=180;
  const blocker=part('barrier',280,200,'block',60,120);blocker.locked=true;f.board.components.push(blocker);
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  assert.ok(out.candidates.length,JSON.stringify(out));
  const c=out.candidates[0];assert.ok(Math.abs(c.offset.x)+Math.abs(c.offset.y)>0);
  assert.ok(!Object.hasOwn(c.poses,'barrier'));
});

test('two rows keep equal edge gaps and complete-envelope centres in a constrained width',()=>{
  const f=fixture();f.board.components=[0,1,2,3].map((i)=>part('item'+i,240+(i%2)*80,240+Math.floor(i/2)*70+i*3,'n'+i,50+i*4,20));
  f.circuit.components=f.board.components.map(c=>({ref:c.ref,role:'resistor'}));
  f.circuit.pcb.layoutRegularity.groups=[{id:'bank',refs:f.board.components.map(c=>c.ref),axis:'x',maxPerRow:2,reason:'Declared local repeated signal bank'}];
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),out=previewPlacementRows(f.board,f.circuit,f.rules);
  assert.ok(out.candidates.length,JSON.stringify(out));
  const row=out.candidates[0].after.row;assert.equal(row.rowCount,2);assert.equal(row.baselineErrorMil,0);
  assert.ok(row.gapSpreadMil<.001);assert.ok(row.laneCenterErrorMil<.001);assert.ok(row.laneGapsMil[0]>=ctx.interGroupGapMil-.001);
});

test('comfort gap distinguishes compact group members from nearby unrelated groups',()=>{
  const f=fixture();f.circuit.pcb.layoutRegularity.intraGroupGapMil=10;f.circuit.pcb.layoutRegularity.interGroupGapMil=70;
  f.circuit.pcb.layoutRegularity.groups[0].refs=['alpha','beta'];f.board.components[1]=part('beta',250,200,'second');
  f.board.components[2]=part('gamma',200,170,'third');
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),r=assessRegularityPlacement(ctx,f.board.components[0],{x:200,y:200});
  assert.ok(!r.crowding.some(p=>p.ref==='beta'));assert.ok(r.crowding.some(p=>p.ref==='gamma'&&p.kind==='INTER_GROUP'&&p.preferredGapMil===70));
  const audit=auditFunctionalRegularity(ctx);assert.ok(audit.densePairs.some(p=>p.from==='alpha'&&p.ref==='gamma'));
  assert.equal(audit.status,'ADVISORY_NOT_ROUTABILITY_PROOF');
});

test('fixed membership survives positions which would change heuristic owner side',()=>{
  const f=fixture(),ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),group=ctx.groups[0];
  const poses=Object.fromEntries(group.refs.map((ref,i)=>[ref,{...ctx.nodes.get(ref),x:100+i*100,y:600+i*30}]));
  const measured=assessFunctionalGroup(ctx,group,poses);
  assert.equal(measured.row.refs.length,3);assert.ok(measured.row.costMil>0);
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  assert.ok(out.budget.available>48);assert.ok(out.budget.considered>48);assert.ok(out.budget.considered<=192);
  assert.equal(out.budget.exhausted,out.budget.available>out.budget.considered);
});

test('regularity guard retains semantic metadata and cache includes separate spacing inputs',()=>{
  const f=fixture(),a=createLayoutRegularityContext(f.board,f.circuit,f.rules),rules=buildRules(f.circuit);
  assert.deepEqual(rules.regularityCircuit.components,f.circuit.components);
  f.circuit.pcb.layoutRegularity.interGroupGapMil=100;
  assert.notEqual(a.key,createLayoutRegularityContext(f.board,f.circuit,rules).key);
  assert.throws(()=>layoutRegularityPolicy({layoutRegularity:{groups:[{id:'bad',refs:['a','b'],reason:'test',maxPerRow:1}]}}));
  assert.throws(()=>layoutRegularityPolicy({layoutRegularity:{preferredGapMil:20,intraGroupGapMil:30}}));
});

test('overlapping rows score all affected members and preserve an already aligned neighbor row',()=>{
  const f=fixture();f.board.components=[part('alpha',200,190,'first'),part('beta',280,230,'second'),part('gamma',340,230,'third')];
  f.circuit.pcb.layoutRegularity={intraGroupGapMil:20,interGroupGapMil:20,groups:[
    {id:'ab',refs:['alpha','beta'],reason:'First functional pair',axis:'x'},
    {id:'bc',refs:['beta','gamma'],reason:'Overlapping second functional pair',axis:'x'}]};
  const ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),before=assessFunctionalGroup(ctx,ctx.groups[0]);
  assert.equal(before.affectedGroups[0].id,'bc');assert.ok(before.affectedGroups[0].costMil<.001);
  const templates=functionalRowTemplates(ctx,ctx.groups[0]);
  assert.ok(templates.some(t=>t.rowRegressions.includes('bc')),'regression is visible before final admission');
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  assert.ok(out.rejectedSample.some(r=>r.reason==='RELATED_ROW_REGRESSION'));
  for(const c of out.candidates){
    assert.ok(c.after.costMil<c.before.costMil);
    for(const g of c.after.affectedGroups){const old=c.before.affectedGroups.find(a=>a.id===g.id);
      if(old.baselineErrorMil<=ctx.toleranceMil)assert.ok(g.baselineErrorMil<=ctx.toleranceMil);
      if(old.costMil<=ctx.toleranceMil)assert.ok(g.costMil<=ctx.toleranceMil);
    }
  }
});

const visualFixture=()=>{
  const f=fixture();delete f.circuit.pcb.layoutRegularity;
  f.board.components=[part('left-a',265,220,'terminal-a'),part('left-b',275,285,'terminal-b'),part('left-c',260,350,'terminal-c')];
  const host=(ref,x,nets)=>({...part(ref,x,285,nets[0],100,180),pads:nets.map((net,i)=>({padNumber:String(i),net,x:x-45,y:230+i*30,w:8,h:8,layerId:1}))});
  f.board.components.push(host('near-device',410,['terminal-a','spare-a','spare-b','spare-c']),host('far-device',760,['terminal-b','terminal-c','spare-d','spare-e']));
  f.circuit.components=f.board.components.map(c=>({ref:c.ref,role:c.ref.startsWith('left-')?'resistor':'ic'}));
  f.rules=buildRules(f.circuit);return f;
};
test('nearby different electrical owners get a short visual column without merging service ownership',()=>{
  const f=visualFixture(),ctx=createLayoutRegularityContext(f.board,f.circuit,f.rules),g=ctx.visualGroups.find(g=>g.refs.length===3);
  assert.ok(g);assert.equal(g.axis,'y');assert.equal(g.spatialAnchor,'near-device');assert.equal(g.electricalOwnership,'NOT_INFERRED');
  assert.ok(!ctx.groups.some(g=>g.refs.includes('left-a')&&g.refs.includes('left-b')));
  assert.ok(!ctx.related.get('left-a').has('left-b'));assert.ok(ctx.visualPeers.get('left-a').has('left-b'));
  const audit=auditFunctionalRegularity(ctx);assert.equal(audit.coverage.visualOpportunityRefs,3);assert.ok(audit.visualIssues.length);
  const measured=assessRegularityPlacement(ctx,f.board.components[0],{x:265,y:220});
  assert.ok(measured.groups.some(g=>g.basis==='LOCAL_GEOMETRY_ALIGNMENT'&&g.endpointReview));
  assert.ok(regularityPlacementSamples(ctx,f.board.components[0],[0,90]).some(s=>s.group===g.id));
});
test('visual rows are local and bounded even with a large shared IC and many passives',()=>{
  const f=visualFixture();f.board.components=f.board.components.slice(3,4);
  f.board.components[0].nativeEnvelope={x0:350,x1:450,y0:100,y1:1100};
  f.board.components.push(...Array.from({length:8},(_,i)=>part('q'+i,270+(i%2)*5,140+i*55,'net'+i)));
  f.board.components.push(part('distant-a',270,950,'end-a'),part('distant-b',275,1010,'end-b'));
  f.circuit.components=f.board.components.map(c=>({ref:c.ref,role:c.ref==='near-device'?'ic':'resistor'}));
  const ctx=createLayoutRegularityContext(f.board,f.circuit),groups=ctx.visualGroups;
  assert.ok(groups.length>=3);assert.ok(groups.every(g=>g.refs.length>=2&&g.refs.length<=5));
  assert.ok(!groups.some(g=>g.refs.includes('q7')&&g.refs.includes('distant-a')));
  for(const g of groups)for(const t of functionalRowTemplates(ctx,g)){
    for(const ref of g.refs){const n=ctx.nodes.get(ref),p=t.poses[ref];assert.ok(p.x<400);assert.ok(Math.hypot(p.x-n.x,p.y-n.y)<=g.maxDisplacementMil+.001);}
  }
});
test('common-rail critical parts are visible opportunities but cannot generate aesthetic moves',()=>{
  const f=visualFixture();f.circuit.pcb.powerNets=['supply'];
  f.board.components[0].pads[0].net='supply';f.circuit.components[0].role='decoupling';
  const ctx=createLayoutRegularityContext(f.board,f.circuit),g=ctx.visualGroups.find(g=>g.refs.includes('left-a'));
  assert.ok(g);assert.equal(g.eligible,false);assert.deepEqual(g.blockedRefs,['left-a']);
  assert.deepEqual(functionalRowTemplates(ctx,g),[]);assert.ok(!ctx.arrangementGroups.some(g=>g.refs.includes('left-a')));
  assert.ok(!regularityPlacementSamples(ctx,f.board.components[0],[0,90]).some(s=>s.group===g.id));
  const out=previewPlacementRows(f.board,f.circuit,f.rules);assert.ok(out.pending.some(p=>p.group===g.id&&p.reason==='CRITICAL_ENDPOINT_LIMIT_REQUIRED'));
  assert.equal(out.inventory.coverage.pendingVisualRefs,1);
});
test('visual terminal comparison uses actual pad direction and blocks a farther endpoint trade',()=>{
  const f=visualFixture(),c=f.board.components[0];c.pads=moveApiPads(c,{x:c.x,y:c.y,rotationDeg:180});c.rotationDeg=180;
  const ctx=createLayoutRegularityContext(f.board,f.circuit),g=ctx.visualGroups[0];
  const ref='left-a',n=ctx.nodes.get(ref),before=visualEndpointReview(ctx,g),after=visualEndpointReview(ctx,g,{[ref]:{x:n.x,y:n.y,rotation:0,layer:1}});
  assert.equal(before.maxIncreaseMil,0);assert.ok(after.maxIncreaseMil>10);
  assert.ok(after.endpoints.some(e=>e.from==='left-a.a'&&e.to==='near-device.0'));
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  assert.ok(out.rejectedSample.some(r=>r.reason==='VISUAL_TERMINAL_DISTANCE_REGRESSION'));
  assert.ok(out.candidates.every(c=>!c.endpointReview||c.endpointReview.maxIncreaseMil<=.15));
});
test('visual discovery is optional, pose and net bound, and does not require fixed reference names',()=>{
  const f=visualFixture(),a=createLayoutRegularityContext(f.board,f.circuit);
  f.circuit.pcb.layoutRegularity={visualRows:false};const disabled=createLayoutRegularityContext(f.board,f.circuit);
  assert.equal(disabled.visualGroups.length,0);assert.notEqual(disabled.key,a.key);
  delete f.circuit.pcb.layoutRegularity;
  const names=new Map(f.board.components.map((c,i)=>[c.ref,'replacement-'+i]));
  f.board.components=f.board.components.map(c=>({...c,ref:names.get(c.ref),componentId:'changed-'+c.componentId,pads:c.pads.map(p=>({...p,net:p.net==='0V'?'0V':'renamed-'+p.net}))}));
  f.circuit.components=f.circuit.components.map(c=>({...c,ref:names.get(c.ref)}));
  const renamed=createLayoutRegularityContext(f.board,f.circuit);assert.equal(renamed.visualGroups.length,a.visualGroups.length);
  assert.deepEqual(renamed.visualGroups.map(g=>[g.axis,g.refs.length,g.eligible]),a.visualGroups.map(g=>[g.axis,g.refs.length,g.eligible]));
  assert.throws(()=>layoutRegularityPolicy({layoutRegularity:{visualRows:'yes'}}));
});
test('visual terminal review covers connections within the row, not just outside endpoints',()=>{
  const f=visualFixture();f.board.components[0].pads[1].net='local-link';f.board.components[1].pads[1].net='local-link';
  const ctx=createLayoutRegularityContext(f.board,f.circuit),g=ctx.visualGroups[0],c=f.board.components[1];
  const review=visualEndpointReview(ctx,g,{[c.ref]:{x:c.x,y:c.y+50,rotation:0,layer:1}});
  assert.ok(review.endpoints.some(e=>e.from==='left-a.b'&&e.to==='left-b.b'&&e.increaseMil>40));
});
test('a visual column produces admitted alternatives with terminal checks and explicit missing silk evidence',()=>{
  const f=visualFixture();
  for(let i=0;i<3;i++){const c=f.board.components[i],old=c.x;c.x=250;c.nativeEnvelope.x0+=250-old;c.nativeEnvelope.x1+=250-old;c.pads=c.pads.map(p=>({...p,x:p.x+250-old}));}
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  const c=out.candidates.find(c=>c.basis==='LOCAL_GEOMETRY_ALIGNMENT');assert.ok(c,JSON.stringify(out));
  assert.equal(c.electricalOwnership,'NOT_INFERRED');assert.ok(c.endpointReview.maxIncreaseMil<=.15);
  assert.equal(c.designatorLanes.status,'NOT_VERIFIED');assert.equal(c.designatorLanes.candidates.length,0);
});
test('missing terminal coordinates stay unverified even when a measured component envelope exists',()=>{
  const f=visualFixture();f.board.components[4].pads[0].x=undefined;
  const ctx=createLayoutRegularityContext(f.board,f.circuit),review=visualEndpointReview(ctx,ctx.visualGroups[0]);
  assert.ok(review.unboundPads>0);
  const out=previewPlacementRows(f.board,f.circuit,f.rules,{maxCandidates:192});
  assert.ok(!out.candidates.some(c=>c.basis==='LOCAL_GEOMETRY_ALIGNMENT'));
  assert.ok(out.pending.some(p=>p.reason==='MEASURED_PLACEMENT_GEOMETRY_REQUIRED'));
});
