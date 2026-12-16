import test from 'node:test';
import assert from 'node:assert/strict';
import {gpioPolyline, orderedGpioBundle, checkGpioBundle, bindGpioBundle, gpioRequestMatches} from '../../02-pcb-generator/assets/runtime/interactive/gpio-bundle.mjs';
import {buildRules, checkSegment, checkVia, targetWidth} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindRequiredRoutingRules, verifyRequiredRoutingRequest} from '../../02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {sha256, stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const width=3.9371;
const limits={ballRef:'IC',ballGapMil:.09/.0254,trackGapMil:4.0157,clearanceMil:6,edgeClearanceMil:16};
const pad=(padNumber,net,x,y,through=false)=>({padNumber,net,x,y,layerId:through?12:1,through,
  w:19.685,h:19.685,hw:9.8425,hh:9.8425,rotationDeg:0,shape:'ELLIPSE'});

function scene(){
  const board={copperLayers:4,readIntegrity:{complete:true},lines:[],vias:[],pours:[],solidFills:[],
    outline:{closed:true,count:1,path:[0,0,'L',0,500,500,500,500,0,0,0],bbox:{x0:0,y0:0,x1:500,y1:500}},
    nativeGpioRules:{supported:true,configuration:'test',nets:['IN'],widthMinMil:3.937,padGapMil:3.5433,trackGapMil:4.0157},
    components:[{ref:'IC',pads:[pad('A','IN',100,100),pad('B','',119.685,160)]},
      {ref:'R',pads:[pad('1','IN',100,225),pad('2','OUT',100,275)]},
      {ref:'J',pads:[pad('5','OUT',100,375,true)]}]};
  const expected=new Map([['IN',{from:'IC:A',to:'R:1',widthMil:width,fine:true}],['OUT',{from:'R:2',to:'J:5',widthMil:8,fine:false}]]);
  const routes=[{net:'IN',segments:gpioPolyline('IN',[[100,100],[100,225]],width),vias:[]},
    {net:'OUT',segments:gpioPolyline('OUT',[[100,275],[100,375]],8),vias:[]}];
  const paths=routes.map(r=>({net:r.net,...expected.get(r.net),segmentsSha256:sha256(stableStringify(r.segments))}));
  const pcb={layers:4,routingStyle:{forbidExposedRightAngles:true},layoutServices:[{id:'pins',anchor:'J',role:'series',members:['IC','J','R'],reason:'two-sided series element',
    series:[{source:'IC.A',ref:'R',nearPad:'1',farPad:'2',target:'J.5',maxSourceDistanceMil:300}]}],
    gpioBundle:{schema:'pcb-top-gpio/v1',layerId:1,ballRef:'IC',approvedBy:'user',source:'fixture',widthMil:width,
      ballGapMil:limits.ballGapMil,trackGapMil:limits.trackGapMil,planHash:'7'.repeat(64),paths}};
  const circuit={pcb,nets:[{name:'IN',pins:['IC.A','R.1']},{name:'OUT',pins:['R.2','J.5']}]};
  const roles={IN:{logicalName:'IN',role:'signal'},OUT:{logicalName:'OUT',role:'signal'}};
  const bind=()=>bindGpioBundle(board,pcb,roles,{IN:8,OUT:8});
  const request={action:'connect_path',parameters:{...structuredClone(routes[0]),unit:'mil',widthMil:width}};
  return {board,pcb,circuit,roles,expected,routes,bind,request};
}

test('GPIO bundle orders lanes by the destination, mirrors its turn rows, and rejects crossing pin order',()=>{
  const build=direction=>{
    const lanes=[130,100].map(x=>({net:String(x),escape:[[x,0],[x,10*direction]],to:{x:x+60,y:200*direction}}));
    const options={direction,firstRowMil:direction*70,pitchMil:14,departureMil:15,arrivalMil:20,widthMil:width};
    const result=orderedGpioBundle(lanes,options);
    assert.deepEqual(result.map(r=>r.net),['100','130']);
    assert.deepEqual(result.map(r=>r.rowMil),[84*direction,70*direction]);
    lanes[1].to.x=210;
    assert.throws(()=>orderedGpioBundle(lanes,options),/Crossing/);
    return result.flatMap(r=>r.segments.map(l=>[l.x1,Math.abs(l.y1),l.x2,Math.abs(l.y2),l.layerId]));
  };
  assert.deepEqual(build(1),build(-1));
});

test('GPIO generator merges collinear spans and absorbs a sub-width flat without moving endpoints',()=>{
  const [r]=orderedGpioBundle([{net:'D',escape:[[10,10],[10,20]],to:{x:72,y:200}}],
    {direction:1,firstRowMil:90,pitchMil:15,departureMil:30,arrivalMil:30,widthMil:width});
  assert.deepEqual(r.segments,gpioPolyline('D',[[10,10],[10,59],[72,121],[72,200]],width));
  assert.deepEqual(r.vias,[]);
});

test('GPIO removes a mid-diagonal jog longer than the width without changing escapes or pin order',()=>{
  for(const direction of [-1,1])for(const sign of [-1,1]){
    const escape=[[20,0],[20+sign*12,12*direction],[20+sign*12,32*direction]];
    const lane={net:'D',escape,to:{x:20+sign*152,y:235*direction}};
    const opts={direction,firstRowMil:120*direction,pitchMil:11,departureMil:70,arrivalMil:59,widthMil:width};
    const [r]=orderedGpioBundle([lane],opts);
    assert.deepEqual(r.segments,gpioPolyline('D',[...escape,[20+sign*12,44.5*direction],
      [lane.to.x,184.5*direction],[lane.to.x,lane.to.y]],width));
    assert.equal(r.rowMil,120*direction);
  }
});

test('GPIO does not force a diagonal into a cramped endpoint or a long trunk',()=>{
  const opts={direction:1,firstRowMil:100,pitchMil:12,departureMil:60,arrivalMil:60,widthMil:width};
  const lane={net:'D',escape:[[10,0],[10,38]],to:{x:145,y:162}};
  const segments=r=>orderedGpioBundle([r],opts)[0].segments;
  assert.ok(segments(lane).some(l=>l.y1===100&&l.y2===100&&l.x2-l.x1===15));
  assert.ok(segments({...lane,to:{x:145,y:220}}).every(l=>l.y1!==l.y2));
  assert.ok(segments({...lane,to:{x:200,y:220}}).some(l=>l.y1===l.y2));
});

test('a half-grid bundle row leaves one exact 45-degree segment after native rounding',()=>{
  const [r]=orderedGpioBundle([{net:'X',escape:[[100.535,50]],to:{x:372.15,y:600}}],
    {direction:1,firstRowMil:300,pitchMil:11,departureMil:196,arrivalMil:126,widthMil:width});
  assert.equal(r.segments.length,3);
  const d=r.segments[1];
  assert.ok(Math.abs(d.x2-d.x1-(d.y2-d.y1))<1e-8);
});

test('GPIO offline checks both legs, minimum gap, and a complete path inventory',()=>{
  const {board,routes,expected}=scene();
  const check=()=>checkGpioBundle(board,routes,expected,limits);
  assert.equal(check().ok,true);
  assert.deepEqual(checkGpioBundle(board,routes.slice(0,1),expected,limits).pending,['OUT']);
  board.components[0].pads[1].x=115;
  assert.ok(check().violations.some(v=>v.rule==='PAD'&&v.pad==='IC:B'));
  board.components[0].pads[1].x=119.685;
  routes[0].segments[0].y2=275;
  assert.ok(check().violations.some(v=>v.rule==='ENDPOINT'));
  routes[0].segments[0].layerId=2;
  assert.throws(check,/Invalid GPIO track/);
});

test('GPIO scope rejects altered roles, bypassed resistors, non-top balls and missing rule evidence',()=>{
  for(const change of [s=>s.roles.IN.role='power',s=>s.pcb.layoutServices[0].series[0].farPad='1',
    s=>s.pcb.gpioBundle.paths[0].to='J:5',s=>s.pcb.gpioBundle.paths[1].fine=true,
    s=>s.board.components[0].pads[0].layerId=2,s=>s.board.nativeGpioRules.supported=false,
    s=>s.board.nativeGpioRules.nets.push('OTHER'),s=>s.board.nativeGpioRules.widthMinMil=5,
    s=>s.pcb.gpioBundle.ballGapMil=3,s=>s.pcb.gpioBundle.trackGapMil=3,s=>s.pcb.gpioBundle.widthMil=3,
    s=>s.pcb.netWidths={IN:10},s=>s.board.vias.push({net:'IN'}),s=>s.pcb.gpioBundle.approvedBy='unknown']){
    const s=scene();change(s);assert.throws(s.bind,undefined,String(change));
  }
});

test('GPIO bound request rejects a layer change, via, swapped net, modified point or width',()=>{
  const {bind,request}=scene(),profile=bind();
  assert.ok(gpioRequestMatches(request,profile));
  for(const edit of [p=>p.segments[0].x2++,p=>p.segments[0].layerId=2,p=>p.vias.push({net:'IN'}),
    p=>p.net='OUT',p=>p.widthMil=3,p=>p.unit='mm']){
    const r=structuredClone(request);edit(r.parameters);assert.equal(gpioRequestMatches(r,profile),false);
  }
});

test('GPIO guard keeps default widths and ordinary pad spacing outside the source-bound fine leg',()=>{
  const {board,pcb,circuit,request}=scene(),line=request.parameters.segments[0];
  const defaults=buildRules({pcb}),rules=bindRequiredRoutingRules(board,defaults,circuit);
  assert.equal(targetWidth('IN',defaults).widthMil,8);
  assert.equal(targetWidth('IN',rules).widthMil,width);
  assert.equal(targetWidth('OUT',rules).widthMil,8);
  assert.ok(verifyRequiredRoutingRequest(board,request,rules).ok);
  assert.equal(checkSegment(board,line,rules).checks.find(c=>c.rule==='PAD_CLEARANCE').status,'PASS');
  board.components.push({ref:'OTHER',pads:[pad('1','',115.58,160)]});
  assert.equal(checkSegment(board,line,rules).checks.find(c=>c.rule==='PAD_CLEARANCE').status,'FAIL');
  assert.ok(checkVia(board,{net:'IN',x:300,y:300,holeMil:12,diameterMil:24},rules).checks.some(c=>c.rule==='GPIO_NO_VIAS'&&c.status==='FAIL'));
  request.parameters.vias.push({net:'IN'});
  assert.equal(verifyRequiredRoutingRequest(board,request,rules).ok,false);
});

test('GPIO mixed rules: only two named fine nets may share a tight ball channel',()=>{
  const {board,pcb,circuit,request,expected,routes}=scene();
  const ball=board.components[0].pads[1];
  ball.x=115.58;
  const status=()=>{
    const rules=bindRequiredRoutingRules(board,buildRules({pcb}),circuit);
    return checkSegment(board,request.parameters.segments[0],rules).checks.find(c=>c.rule==='PAD_CLEARANCE').status;
  };
  assert.equal(status(),'FAIL');
  assert.ok(checkGpioBundle(board,routes,expected,limits).violations.some(x=>x.pad==='IC:B'&&x.limit===6));
  ball.net='GND';
  circuit.nets.push({name:'GND',pins:['IC.B']});
  assert.equal(status(),'FAIL');
  ball.net='IN2';circuit.nets.pop();
  board.components[1].pads.push(pad('3','IN2',160,225),pad('4','OUT2',160,275));
  board.components[2].pads.push(pad('6','OUT2',160,375,true));
  circuit.nets.push({name:'IN2',pins:['IC.B','R.3']},{name:'OUT2',pins:['R.4','J.6']});
  pcb.layoutServices[0].series.push({source:'IC.B',ref:'R',nearPad:'3',farPad:'4',target:'J.6',maxSourceDistanceMil:300});
  board.nativeGpioRules.nets.push('IN2');
  for(const [net,from,to,fine,points] of [['IN2','IC:B','R:3',true,[[115.58,160],[160,204.42],[160,225]]],['OUT2','R:4','J:6',false,[[160,275],[160,375]]]]){
    const widthMil=fine?width:8,segments=gpioPolyline(net,points,widthMil);
    expected.set(net,{from,to,widthMil,fine});routes.push({net,segments,vias:[]});
    pcb.gpioBundle.paths.push({net,from,to,fine,segmentsSha256:sha256(stableStringify(segments))});
  }
  assert.equal(status(),'PASS');assert.equal(checkGpioBundle(board,routes,expected,limits).ok,true);
  ball.x=115;assert.equal(status(),'FAIL');
});
