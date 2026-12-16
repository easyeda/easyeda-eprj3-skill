import test from 'node:test';
import assert from 'node:assert/strict';
import {projectBranchConstraints} from '../../02-pcb-generator/assets/runtime/interactive/continuation.mjs';

const pair={name:'LINK',positive:'DATA_P',negative:'DATA_N',
  positivePath:{source:'J1.3',target:'U1.3'},negativePath:{source:'J1.4',target:'U1.4'}};
function fixture(){
  const source={components:[{ref:'J1'},{ref:'U1'}],
    nets:['PWR','OTHER_PWR','DATA_P','DATA_N','GND','AUX'].map((name,index)=>({name,pins:['J1.'+(index+1),'U1.'+(index+1)]})),
    pcb:{boardProfile:'general',layers:4,groundNets:['GND'],powerNets:['PWR','OTHER_PWR'],
      netRoles:{PWR:'power',OTHER_PWR:'power',GND:'ground'},differentialPairs:[structuredClone(pair)]}};
  return {source,constraints:{pcb:structuredClone(source.pcb)}};
}
const prepare=(f,extra)=>projectBranchConstraints(f.constraints,extra,f.source);

test('string power declarations gain explicit width and current without reordering or mutating inputs',()=>{
  const f=fixture(),extra={powerNets:[{name:'PWR',widthMil:24,currentA:1}]},before=JSON.stringify({f,extra});
  const p=prepare(f,extra);
  assert.equal(JSON.stringify({f,extra}),before);
  assert.deepEqual(p.constraints.pcb.powerNets,[extra.powerNets[0],'OTHER_PWR']);
  assert.deepEqual(p.circuit.components,f.source.components);assert.deepEqual(p.circuit.nets,f.source.nets);
  assert.deepEqual(p.constraints.pcb.differentialPairs,f.constraints.pcb.differentialPairs);
  assert.equal(p.required.routeWidths.PWR,24);
  assert.equal(p.required.powerNets.find(row=>row.name==='PWR').targetSource,'project');
  assert.ok(p.plan.pending.some(row=>row.rule==='CURRENT_CAPACITY'&&row.net==='PWR'));
});

test('power refinement preserves every existing width and current value including stronger replacements',()=>{
  const f=fixture();f.constraints.pcb.powerNets=[{name:'PWR',widthMil:24}];
  const first=prepare(f,{powerNets:[{name:'PWR',widthMil:24,currentA:1}]});
  f.constraints=first.constraints;
  const exact={powerNets:[{name:'PWR',widthMil:24,currentA:1}]};
  assert.deepEqual(prepare(f,exact).constraints,f.constraints);
  for(const item of ['PWR',{name:'PWR',widthMil:24},{name:'PWR',currentA:1},
    {name:'PWR',widthMil:28,currentA:1},{name:'PWR',widthMil:20,currentA:1},
    {name:'PWR',widthMil:24,currentA:2},{name:'PWR',widthMil:24,currentA:.5}])
    assert.throws(()=>prepare(f,{powerNets:[item]}),/replace|remove|explicit widthMil/,JSON.stringify(item));
});

test('power width refinement cannot reduce the prior default or a larger explicit net target',()=>{
  const f=fixture();
  assert.throws(()=>prepare(f,{powerNets:[{name:'PWR',widthMil:12}]}),/weaken/);
  assert.equal(prepare(f,{powerNets:[{name:'PWR',widthMil:20}]}).required.routeWidths.PWR,20);
  f.constraints.pcb.netWidths={PWR:28};
  assert.throws(()=>prepare(f,{powerNets:[{name:'PWR',widthMil:24}]}),/weaken/);
  assert.equal(prepare(f,{powerNets:[{name:'PWR',widthMil:28}]}).required.routeWidths.PWR,28);
});

test('a first power declaration preserves the existing role target and stricter overrides',()=>{
  const f=fixture();f.constraints.pcb.powerNets=['OTHER_PWR'];
  assert.throws(()=>prepare(f,{powerNets:[{name:'PWR',widthMil:8}]}),/weaken/);
  assert.equal(prepare(f,{powerNets:[{name:'PWR',widthMil:20}]}).required.routeWidths.PWR,20);
  f.constraints.pcb.netWidths={PWR:28};
  assert.throws(()=>prepare(f,{powerNets:[{name:'PWR',widthMil:24}]}),/weaken/);
  assert.equal(prepare(f,{powerNets:[{name:'PWR',widthMil:28}]}).required.routeWidths.PWR,28);
});

test('an added current declaration always requires its explicit project width',()=>{
  for(const net of ['PWR','AUX']){
    const f=fixture();
    assert.throws(()=>prepare(f,{powerNets:[{name:net,currentA:1}]}),/explicit widthMil/);
    const p=prepare(f,{powerNets:[{name:net,widthMil:24,currentA:1}]});
    assert.equal(p.required.powerNets.find(row=>row.name===net).currentA,1);
    assert.ok(p.plan.pending.some(row=>row.rule==='CURRENT_CAPACITY'&&row.net===net));
  }
});

test('power engineering fields reject null, nonnumbers, nonfinite and nonpositive values',()=>{
  const f=fixture();
  for(const key of ['widthMil','currentA'])for(const value of [undefined,null,'24',true,NaN,Infinity,-Infinity,0,-1]){
    const item={name:'PWR',widthMil:24,[key]:value};
    assert.throws(()=>prepare(f,{powerNets:[item]}),/positive finite/,key+':'+String(value));
  }
});

test('project refinement cannot introduce neck allowances, unknown fields or altered network identities',()=>{
  const f=fixture();
  for(const item of [{name:'PWR',widthMil:24,neckMaxMil:1},
    {name:'PWR',widthMil:24,neckExceptions:[]},{name:'PWR',widthMil:24,skipChecks:true},
    {name:'MISSING',widthMil:24},{name:'PWR',widthMil:24,net:'OTHER_PWR'}])
    assert.throws(()=>prepare(f,{powerNets:[item]}),undefined,JSON.stringify(item));
  assert.throws(()=>prepare(f,{powerNets:[{name:'PWR',widthMil:24},{name:'PWR',widthMil:24}]}),/identity|fields/);
});

test('an existing pair gains only missing engineering values while retaining exact paths and other declarations',()=>{
  const f=fixture(),declaration={...pair,widthMil:12,gapMil:8,impedanceOhm:100,maxSkewMil:0};
  const before=JSON.stringify(f),p=prepare(f,{differentialPairs:[declaration]});
  assert.equal(JSON.stringify(f),before);
  assert.deepEqual(p.constraints.pcb.differentialPairs,[declaration]);
  assert.deepEqual(p.constraints.pcb.powerNets,f.constraints.pcb.powerNets);
  assert.equal(p.required.routeWidths.DATA_P,12);assert.equal(p.required.routeWidths.DATA_N,12);
  assert.equal(p.plan.pending.some(row=>row.rule==='DIFF_SKEW'),false);
  assert.ok(p.plan.pending.some(row=>row.rule==='IMPEDANCE'));
});

test('partially refined pairs can gain remaining values and repeat idempotently',()=>{
  const f=fixture();f.constraints.pcb.differentialPairs=[{...pair,widthMil:12,gapMil:8}];
  const declaration={...f.constraints.pcb.differentialPairs[0],impedanceOhm:100,maxSkewMil:4};
  const p=prepare(f,{differentialPairs:[declaration]});
  f.constraints=p.constraints;
  assert.deepEqual(prepare(f,{differentialPairs:[structuredClone(declaration)]}).constraints,f.constraints);
});

test('existing pair values cannot be replaced even with nominally stricter requirements',()=>{
  const f=fixture(),declaration={...pair,widthMil:12,gapMil:8,impedanceOhm:100,maxSkewMil:4};
  f.constraints.pcb.differentialPairs=[declaration];
  for(const [key,value] of [['widthMil',14],['widthMil',10],['gapMil',10],['gapMil',6],
    ['impedanceOhm',90],['maxSkewMil',2],['maxSkewMil',6]])
    assert.throws(()=>prepare(f,{differentialPairs:[{...declaration,[key]:value}]}),/replace|remove/,key+':'+value);
});

test('omitting any existing pair value or endpoint path is rejected as removal',()=>{
  const f=fixture(),declaration={...pair,widthMil:12,gapMil:8,impedanceOhm:100,maxSkewMil:4};
  f.constraints.pcb.differentialPairs=[declaration];
  for(const key of ['positivePath','negativePath','widthMil','gapMil','impedanceOhm','maxSkewMil']){
    const item=structuredClone(declaration);delete item[key];
    assert.throws(()=>prepare(f,{differentialPairs:[item]}),/replace|remove/,key);
  }
});

test('pair refinement cannot reverse source paths or replace the positive and negative nets',()=>{
  const f=fixture();
  for(const item of [{...pair,positivePath:{source:'U1.3',target:'J1.3'},maxSkewMil:4},
    {...pair,negativePath:{source:'U1.4',target:'J1.4'},maxSkewMil:4},
    {...pair,positive:'DATA_N',negative:'DATA_P',positivePath:pair.negativePath,negativePath:pair.positivePath},
    {...pair,negative:'AUX',negativePath:{source:'J1.6',target:'U1.6'}},
    {...pair,positivePath:{source:'J1.3',target:'U1.6'}}])
    assert.throws(()=>prepare(f,{differentialPairs:[item]}),undefined,JSON.stringify(item));
});

test('pair engineering values reject missing-value placeholders and invalid ranges while allowing zero skew',()=>{
  const f=fixture();
  for(const key of ['widthMil','gapMil','impedanceOhm','maxSkewMil']){
    const values=[undefined,null,'12',true,NaN,Infinity,-Infinity,-1,...(key==='maxSkewMil'?[]:[0])];
    for(const value of values)assert.throws(()=>prepare(f,{differentialPairs:[{...pair,[key]:value}]}),/allowed range/,key+':'+String(value));
  }
  assert.equal(prepare(f,{differentialPairs:[{...pair,maxSkewMil:0}]}).plan.pending.some(row=>row.rule==='DIFF_SKEW'),false);
});

test('pair width additions respect the previous signal default and both overridden network widths',()=>{
  const f=fixture();
  assert.throws(()=>prepare(f,{differentialPairs:[{...pair,widthMil:6}]}),/weaken/);
  assert.equal(prepare(f,{differentialPairs:[{...pair,widthMil:8}]}).required.routeWidths.DATA_P,8);
  f.constraints.pcb.netWidths={DATA_P:14,DATA_N:14};
  assert.throws(()=>prepare(f,{differentialPairs:[{...pair,widthMil:12}]}),/weaken/);
  assert.equal(prepare(f,{differentialPairs:[{...pair,widthMil:14}]}).required.routeWidths.DATA_N,14);
});

test('a first pair declaration preserves previous signal targets and stricter overrides',()=>{
  const f=fixture();f.constraints.pcb.differentialPairs=[];
  assert.throws(()=>prepare(f,{differentialPairs:[{...pair,widthMil:6}]}),/weaken/);
  const defaultWidth=prepare(f,{differentialPairs:[{...pair,widthMil:8}]});
  assert.equal(defaultWidth.required.routeWidths.DATA_P,8);
  assert.equal(defaultWidth.required.routeWidths.DATA_N,8);
  f.constraints.pcb.netWidths={DATA_P:14,DATA_N:14};
  assert.throws(()=>prepare(f,{differentialPairs:[{...pair,widthMil:12}]}),/weaken/);
  const explicitWidth=prepare(f,{differentialPairs:[{...pair,widthMil:14}]});
  assert.equal(explicitWidth.required.routeWidths.DATA_P,14);
  assert.equal(explicitWidth.required.routeWidths.DATA_N,14);
});

test('unchanged explicit widths retain stricter network overrides while gaining other fields',()=>{
  const f=fixture();
  f.constraints.pcb.powerNets=[{name:'PWR',widthMil:20}];
  f.constraints.pcb.differentialPairs=[{...pair,widthMil:8}];
  f.constraints.pcb.netWidths={PWR:28,DATA_P:14,DATA_N:14};
  const extra={powerNets:[{name:'PWR',widthMil:20,currentA:1}],
    differentialPairs:[{...pair,widthMil:8,maxSkewMil:4}]};
  const p=prepare(f,extra);
  assert.deepEqual(p.constraints.pcb.netWidths,f.constraints.pcb.netWidths);
  assert.equal(p.required.routeWidths.PWR,28);
  assert.equal(p.required.routeWidths.DATA_P,14);
  assert.equal(p.required.routeWidths.DATA_N,14);
  assert.deepEqual(prepare({...f,constraints:p.constraints},extra).constraints,p.constraints);
});

test('subset refinement retains all unmentioned declarations and never turns source pins into new networks',()=>{
  const f=fixture(),declaration={...pair,maxSkewMil:4},extra={powerNets:[{name:'PWR',widthMil:24}],differentialPairs:[declaration]};
  const p=prepare(f,extra);
  assert.deepEqual(p.constraints.pcb.powerNets,[{name:'PWR',widthMil:24},'OTHER_PWR']);
  assert.deepEqual(p.circuit.nets,f.source.nets);
  assert.throws(()=>prepare(f,{differentialPairs:[{...declaration,name:'REPLACEMENT'}]}),/Invalid project parameters/);
  assert.throws(()=>prepare(f,{differentialPairs:[declaration,declaration]}),/identity|fields/);
});
