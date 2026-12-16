import test from 'node:test';
import assert from 'node:assert/strict';
import {checkSegment,checkVia} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {groundLandingHaloFits} from '../../02-pcb-generator/assets/runtime/scripts/pcb-ground-access.mjs';
import {pcbRules} from '../../02-pcb-generator/assets/runtime/scripts/pcb-rules.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';

function fixture(layers=2){
  const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
  const constraints={pcb:{layers,outline,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
    groundAccess:{widthMil:8,minExtensionMil:120,maxExtensionMil:160,stepMil:20},
    groundPour:{net:'RETURN',layers:layers===2?[1,2]:[1,2,15,16],insetMil:20,viaDiameterMil:25.6,viaHoleMil:12.6,
      accessWidthMil:8,minExtensionMil:120,maxExtensionMil:160,stepMil:20}}};
  const board={copperLayers:layers,outline:{path:outline,bbox:{x0:0,y0:0,x1:1000,y1:1000}},
    lines:[],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true},
    nativeHoleRules:{supported:true,holeClearanceMil:0.3/0.0254},
    components:[['GROUND','RETURN',300,300],['DATA_A','DATA',100,800],['DATA_B','DATA',800,800]].map(([ref,net,x,y])=>({
      componentId:ref,ref,x,y,rotationDeg:0,layerId:1,
      pads:[{padNumber:'1',net,x,y,w:20,h:12,hw:10,hh:6,rotationDeg:0,layerId:1}]}))};
  const {rules}=groundBindingFixture(board,constraints),access=rules.fanoutBinding.groundAccessPlan.access[0];
  assert.equal(rules.fanoutBinding.ok,true);
  return {board,rules,access,constraints};
}
const reservation=result=>result.checks.find(c=>c.rule==='GROUND_ACCESS_RESERVATION');
const check=(board,object,rules)=>checkSegment(board,object,rules,{requireNetMembership:false,anchor:'none'});
function haloTrack(f,layerId){
  const v=f.access.via,y=v.y+v.diameter/2+f.rules.clearanceMil+4+2;
  return {net:'DATA',layerId,x1:v.x-8,y1:y,x2:v.x+8,y2:y,widthMil:8};
}

test('one blocked landing layer is allowed while another real pour layer remains clear',()=>{
  const f=fixture(),track=haloTrack(f,1),result=check(f.board,track,f.rules);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(reservation(result).conflicts,[]);
  assert.ok(track.y1-track.widthMil/2-f.access.via.y-f.access.via.diameter/2>f.rules.clearanceMil);
});

for(const layers of [2,4])test(`the last clear landing layer is protected on a ${layers}-layer board`,()=>{
  const f=fixture(layers),all=layers===2?[1,2]:[1,2,15,16],last=all.pop();
  f.board.lines.push(...all.map((layerId,i)=>({...haloTrack(f,layerId),id:'old-'+i})));
  const result=check(f.board,haloTrack(f,last),f.rules),proof=reservation(result);
  assert.equal(result.ok,false);assert.equal(proof.status,'FAIL');
  assert.deepEqual(proof.conflicts.map(c=>c.kind),['landing'],'barrel and corridor clearance still pass');
  assert.equal(proof.conflicts[0].reason,'GROUND_VIA_LANDING_BLOCKED');
});

test('a new through via cannot block every landing layer despite clearing the barrel and corridor',()=>{
  const f=fixture(4),v=f.access.via;
  const via={net:'DATA',x:v.x,y:v.y+v.diameter/2+12+f.rules.clearanceMil+2,diameterMil:24,holeMil:12};
  const result=checkVia(f.board,via,f.rules),proof=reservation(result);
  assert.equal(result.ok,false);assert.equal(proof.status,'FAIL');
  assert.deepEqual(result.conflicts,[]);
  assert.deepEqual(proof.conflicts.map(c=>c.kind),['landing']);
});

test('ordinary ground barrel and corridor protections still reject new foreign copper',()=>{
  const f=fixture(),v=f.access.via,l=f.access.parts[0];
  const barrel=check(f.board,{net:'DATA',layerId:2,x1:v.x-8,y1:v.y,x2:v.x+8,y2:v.y,widthMil:8},f.rules);
  assert.ok(reservation(barrel).conflicts.some(c=>c.kind==='via'));
  const x=(l.x1+l.x2)/2,y=(l.y1+l.y2)/2;
  const corridor=check(f.board,{net:'DATA',layerId:l.layer,x1:x,y1:y-12,x2:x,y2:y+12,widthMil:8},f.rules);
  assert.ok(reservation(corridor).conflicts.some(c=>c.pad===f.access.pad&&c.kind===undefined));
});

test('old blocked landings do not reject unrelated signal repair or pretend to become valid',()=>{
  const f=fixture();f.board.lines.push(...[1,2].map(layerId=>({...haloTrack(f,layerId),id:'old-'+layerId})));
  const ctx={outline:f.board.outline,copperLayers:2,pads:f.rules.fanoutBinding.nativePads,
    lines:f.board.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil})),vias:[]};
  assert.equal(groundLandingHaloFits(f.access.via,f.rules.groundAccess.widthMil,ctx),false);
  const result=check(f.board,{net:'DATA',layerId:1,x1:700,y1:700,x2:720,y2:700,widthMil:8},f.rules);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(reservation(result).status,'PASS');
});

test('new copper cannot further occupy an already blocked landing',()=>{
  const f=fixture(),v=f.access.via;
  f.board.vias.push({id:'old-blocker',net:'OTHER',x:v.x,y:v.y+v.diameter/2+12+f.rules.clearanceMil+2,diameterMil:24,holeMil:12});
  const track=haloTrack(f,1);track.y1=v.y-(track.y1-v.y);track.y2=track.y1;
  const result=check(f.board,track,f.rules);
  assert.equal(reservation(result).status,'FAIL');
  assert.deepEqual(reservation(result).conflicts.map(c=>c.kind),['landing']);
});

test('native pad centers prevent rounded API geometry from inventing a clear landing layer',()=>{
  const f=fixture(),v=f.access.via,x=v.x,
    y=v.y+v.diameter/2+f.rules.groundAccess.widthMil+5+pcbRules.planePad+.08;
  f.board.components.push({componentId:'BLOCKER',ref:'BLOCKER',x,y,rotationDeg:0,layerId:1,
    pads:[{padNumber:'1',net:'OTHER',x,y,w:10,h:10,hw:5,hh:5,rotationDeg:0,layerId:1}]});
  const exact=groundBindingFixture(f.board,f.constraints),rounded=structuredClone(f.board);
  exact.raw.pads=exact.raw.pads.map(({polygonPoints,...p})=>({...p,shape:'RECT'}));
  rounded.components.at(-1).y+=.04;rounded.components.at(-1).pads[0].y+=.04;
  const rules=bindFanoutRules(rounded,exact.rules,exact.raw,exact.circuit);
  assert.deepEqual(rules.fanoutBinding.groundAccessPlan.vias,f.rules.fanoutBinding.groundAccessPlan.vias);
  const track=haloTrack(f,2),ctx={outline:rounded.outline,copperLayers:2,vias:[],
    pads:rules.fanoutBinding.nativePads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})),
    lines:[{...track,layer:2,w:track.widthMil}]};
  assert.equal(groundLandingHaloFits(v,f.rules.groundAccess.widthMil,ctx),false);
  ctx.pads=ctx.pads.map(p=>p.ref==='BLOCKER'?{...p,y:p.y+.04}:p);
  assert.equal(groundLandingHaloFits(v,f.rules.groundAccess.widthMil,ctx),true,'rounded pad would incorrectly leave layer 1 available');
  assert.equal(reservation(check(rounded,track,rules)).status,'FAIL');
});

test('the landing halo includes the full pour clearance and planning margin',()=>{
  const f=fixture(),v=f.access.via,width=f.rules.groundAccess.widthMil;
  const radius=v.diameter/2+width,near={net:'DATA',layer:1,w:8,x1:v.x-8,y1:v.y+radius+4+pcbRules.planeTrack,
    x2:v.x+8,y2:v.y+radius+4+pcbRules.planeTrack};
  const ctx={outline:f.board.outline,copperLayers:2,pads:f.rules.fanoutBinding.nativePads,vias:[],
    lines:[{...near,layer:2},{...near,layer:1}]};
  assert.equal(groundLandingHaloFits(v,width,ctx),false);
  ctx.lines=ctx.lines.map(l=>({...l,y1:l.y1+.2,y2:l.y2+.2}));
  assert.equal(groundLandingHaloFits(v,width,ctx),true);
});
