import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyLayout,predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {placementPolicy,nativePlacementNodes,placementBoundary,preferredConnectorDefault,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {buildRules,checkPlacement} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {nativePlacementView} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {copperBoundaryCheck} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';

const rectangle=[0,0,'L',1000,0,1000,800,0,800,0,0];
const path=[-40,-20,'L',40,-20,40,20,-40,20,-40,-20];
function fixture({inset=0,edge='left',source='user_preferred'}={}){
  const refs=['PORT','CORE'],poses={PORT:{x:40+inset,y:250,rotation:0,layer:1},CORE:{x:400,y:250,rotation:0,layer:1}};
  const raw={ok:true,pads:refs.map(ref=>({ref,k:ref+':1',num:'1',net:'DATA',x:poses[ref].x,y:poses[ref].y,rx:poses[ref].x,ry:poses[ref].y,hw:10,hh:5,ang:0,layer:1,through:false,shape:'RECT'})),
    lines:[],vias:[],pours:[],solidFills:[],docs:[{docType:'PCB',meta:{uuid:'board'},recs:[{type:'POLY',id:'outline',body:{layerId:11,path:rectangle}},
      ...refs.map(ref=>({type:'COMPONENT',id:ref,body:{x:poses[ref].x,y:poses[ref].y,angle:0,layerId:1,attrs:{Designator:ref,Footprint:'fp-'+ref}}}))]},
    ...refs.map(ref=>({docType:'FOOTPRINT',meta:{uuid:'fp-'+ref},recs:[{type:'POLY',id:'body',body:{layerId:3,width:0,path}}]}))]};
  const circuit={name:'preferred-connector',components:refs.map(ref=>({ref,part:'test',lcsc:'C1',value:'test'})),nets:[{name:'DATA',pins:refs.map(ref=>ref+'.1')}],
    pcb:{layers:2,outline:rectangle,layoutOnly:true,connectors:[{ref:'PORT',edge,matingAxis:'z'}],positions:{PORT:[poses.PORT.x,poses.PORT.y]},
      positionSources:{PORT:source},rotations:{PORT:0},componentLayers:{PORT:1}}};
  return {raw,circuit};
}
function preferred(f){
  const node=nativePlacementNodes(f.raw,f.circuit).find(node=>node.ref==='PORT'),policy=placementPolicy(f.circuit.pcb);
  return preferredConnectorDefault(node,node,f.circuit.pcb.outline,policy,geometryBox(node.geometry,node));
}
const project=f=>verifyProjectConstraints(f.raw,f.circuit);
const boardFor=f=>({components:nativePlacementNodes(f.raw,f.circuit).map(node=>({componentId:node.id,ref:node.ref,x:node.x,y:node.y,rotationDeg:node.rotation,layerId:node.layer,
  pads:node.pads.map(p=>({padNumber:p.num,net:p.net,x:p.rx,y:p.ry,w:p.hw*2,h:p.hh*2,rotationDeg:p.ang,layerId:p.layer}))})),outline:f.circuit.pcb.outline,lines:[],vias:[],pours:[]});

test('complete unchanged native connector preferences retain containment while defaults remain diagnostics',()=>{
  for(const inset of [0,9,19,24]){
    const f=fixture({inset}),before=JSON.stringify(f),layout=verifyLayout(f.raw,f.circuit),result=project(f);
    assert.equal(layout.ok,true,JSON.stringify(layout));assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(layout.diagnostics.length,1);assert.equal(layout.diagnostics[0].status,'NOT_VERIFIED');
    assert.equal(result.checks.find(check=>check.rule==='CONNECTOR_CONTAINMENT:PORT').status,'PASS');
    assert.equal(result.checks.some(check=>check.rule==='CONNECTOR_EDGE:PORT'),false);
    assert.equal(result.diagnostics.find(check=>check.rule==='CONNECTOR_EDGE:PORT').status,'NOT_VERIFIED');
    assert.equal(JSON.stringify(f),before);
  }
});

test('guard receives the same policy without changing copper-edge clearance',()=>{
  const f=fixture(),board=nativePlacementView(boardFor(f),f.raw,f.circuit),rules=buildRules(f.circuit);
  assert.equal(checkPlacement(board,board.components[0],{x:40,y:250,rotationDeg:0,layerId:1},rules).ok,true);
  assert.equal(rules.edgeClearanceMil,12);
  const copper={layerId:1,x1:4,y1:200,x2:4,y2:300,widthMil:8};
  assert.equal(copperBoundaryCheck(f.circuit.pcb.outline,copper,rules.edgeClearanceMil).status,'FAIL');
  assert.equal(checkPlacement(board,board.components[0],{x:41,y:250,rotationDeg:0,layerId:1},rules).ok,false);
});

test('missing or generated pose provenance cannot adopt defaults',()=>{
  for(const [name,change] of [
    ['missing position',f=>delete f.circuit.pcb.positions.PORT],
    ['missing x',f=>f.circuit.pcb.positions.PORT=[undefined,250]],
    ['missing y',f=>f.circuit.pcb.positions.PORT=[40,undefined]],
    ['missing angle',f=>delete f.circuit.pcb.rotations.PORT],
    ['missing layer',f=>delete f.circuit.pcb.componentLayers.PORT],
    ['missing source',f=>delete f.circuit.pcb.positionSources.PORT],
    ['generated',f=>f.circuit.pcb.positionSources.PORT='generated_seed'],
    ['agent choice',f=>f.circuit.pcb.positionSources.PORT='agent_choice'],
    ['stale preference',f=>f.circuit.pcb.positionPreferences={PORT:[41,250]}],
  ]){
    const f=fixture();change(f);assert.equal(preferred(f),null,name);
    assert.equal(verifyLayout(f.raw,f.circuit).ok,false,name);assert.equal(project(f).ok,false,name);
  }
});

test('native pose matching includes both coordinates, wrapped angle and exact assembly face',()=>{
  for(const pose of [{x:41,y:250,rotation:0,layer:1},{x:40,y:251,rotation:0,layer:1},{x:40,y:250,rotation:1,layer:1},{x:40,y:250,rotation:0,layer:2}]){
    const f=fixture();f.raw=predictPlacementGeometry(f.raw,{PORT:pose});assert.equal(preferred(f),null,JSON.stringify(pose));
  }
  const wrapped=fixture();wrapped.circuit.pcb.rotations.PORT=360;assert.equal(preferred(wrapped).ok,true);
  const serialized=fixture();serialized.circuit.pcb.positions.PORT[0]+=.00005;assert.equal(preferred(serialized).ok,true);
  serialized.circuit.pcb.positions.PORT[0]+=.000002;assert.equal(preferred(serialized),null);
});

test('nearest declared side is mandatory; canonical and automatic sides share containment',()=>{
  for(const edge of ['left','min-x','auto']){const f=fixture({edge});assert.equal(preferred(f).ok,true);assert.equal(project(f).ok,true);}
  const wrong=fixture({edge:'max-x'});assert.equal(preferred(wrong).nearest,false);assert.equal(verifyLayout(wrong.raw,wrong.circuit).ok,false);assert.equal(project(wrong).ok,false);
  for(const edge of ['right','max-x','auto']){
    const f=fixture({edge});f.raw=predictPlacementGeometry(f.raw,{PORT:{x:960,y:250,rotation:0,layer:1}});f.circuit.pcb.positions.PORT=[960,250];
    assert.equal(preferred(f).edge,'right');assert.equal(project(f).ok,true);
  }
});

test('actual outside body and concave notch remain failures even when corners are inside',()=>{
  const outside=fixture({inset:-.0001});assert.equal(verifyLayout(outside.raw,outside.circuit).ok,false);assert.equal(project(outside).ok,false);
  const f=fixture(),notch=[0,0,'L',1000,0,1000,800,300,800,300,245,290,245,290,800,0,800,0,0];
  f.circuit.pcb.outline=notch;f.raw.docs[0].recs[0].body.path=notch;
  f.raw=predictPlacementGeometry(f.raw,{PORT:{x:295,y:250,rotation:0,layer:1}});f.circuit.pcb.positions.PORT=[295,250];
  const proof=preferred(f);assert.equal(proof.ok,false);assert.ok(proof.insetMil<0);
  assert.equal(verifyLayout(f.raw,f.circuit).ok,false);assert.equal(project(f).ok,false);
});

test('explicit margin and connector target retain their strict project semantics',()=>{
  const margin=fixture();margin.circuit.pcb.edgeClearanceMil=12;
  assert.equal(verifyLayout(margin.raw,margin.circuit).ok,false);assert.equal(project(margin).ok,false);
  margin.circuit.pcb.edgeClearanceMil=0;assert.equal(verifyLayout(margin.raw,margin.circuit).ok,true);assert.equal(project(margin).ok,true);
  for(const target of [0,20]){
    const f=fixture();f.circuit.pcb.connectorInsetMil=target;
    assert.equal(verifyLayout(f.raw,f.circuit).ok,false);assert.equal(project(f).checks.find(check=>check.rule==='CONNECTOR_EDGE:PORT').status,target===0?'PASS':'FAIL');
    f.circuit.pcb.edgeClearanceMil=0;assert.equal(project(f).ok,target===0);
  }
  const exact=fixture({inset:20});exact.circuit.pcb.connectorInsetMil=20;assert.equal(project(exact).ok,true);
});

test('null and malformed parameters never become undeclared defaults',()=>{
  for(const key of ['componentGapMil','edgeClearanceMil','connectorInsetMil'])for(const value of [null,-1,NaN,Infinity,'20',{}]){
    const f=fixture();f.circuit.pcb[key]=value;assert.throws(()=>placementPolicy(f.circuit.pcb),undefined,key+':'+String(value));assert.equal(project(f).ok,false);
  }
  for(const connectors of [null,{},[null],[{ref:'PORT'},{ref:'PORT'}],[{ref:'PORT',edge:null}],[{ref:'PORT',edge:'unknown'}],[{ref:'UNKNOWN',edge:'left'}]]){
    const f=fixture();f.circuit.pcb.connectors=connectors;
    assert.equal(project(f).ok,false,JSON.stringify(connectors));
  }
});

test('orientation, source footprint identity, mechanical locks and component gaps remain strict',()=>{
  for(const connector of [
    {ref:'PORT',edge:'left',matingDirection:[1,0],orientationEvidence:'Exact source mating direction'},
    {ref:'PORT',edge:'left',matingAxis:'z',expectedFootprint:'another-footprint'},
  ]){const f=fixture();f.circuit.pcb.connectors=[connector];assert.equal(project(f).ok,false);}
  const gap=fixture();gap.raw=predictPlacementGeometry(gap.raw,{CORE:{x:121,y:250,rotation:0,layer:1}});
  assert.equal(verifyLayout(gap.raw,gap.circuit).ok,false);assert.deepEqual(verifyLayout(gap.raw,gap.circuit).overlaps,[['PORT','CORE']]);
  const locked=fixture({source:'mechanical_fixed'});locked.circuit.pcb.lockedRefs=['PORT'];assert.equal(verifyLayout(locked.raw,locked.circuit).ok,true);
  locked.raw=predictPlacementGeometry(locked.raw,{PORT:{x:40,y:251,rotation:0,layer:1}});assert.deepEqual(verifyLayout(locked.raw,locked.circuit).fixedViolations,['PORT']);
});

test('estimated geometry cannot inherit native connector preservation',()=>{
  const f=fixture(),node=nativePlacementNodes(f.raw,f.circuit)[0],policy=placementPolicy(f.circuit.pcb);
  node.geometry.source='estimated';assert.equal(preferredConnectorDefault(node,node,f.circuit.pcb.outline,policy),null);
  assert.equal(placementBoundary(node,node,f.circuit.pcb.outline,policy).ok,false);
});
