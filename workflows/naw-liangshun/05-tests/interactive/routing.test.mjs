import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRouteApplication, routingInput, routeSignalNetNames, degenerateRouteLines } from '../../02-pcb-generator/assets/runtime/interactive/routing.mjs';
const before=()=>({components:[{componentId:'c',ref:'U',x:100.0000003,y:200,pads:[]}],lines:[],vias:[],pours:[],readIntegrity:{complete:true}});
const route={lines:[{net:'N',layer:1,x1:100,y1:200,x2:200,y2:200,w:8}],vias:[{net:'N',x:200,y:200,diameter:24,holeDiameter:12}]};
const plan={planHash:'h',route};
test('route verification proves geometry and drill dimensions and tolerates native numeric serialization',()=>{
  const b=before(),a={...structuredClone(b),lines:[{id:'l',...route.lines[0]}],vias:[{id:'v',...route.vias[0]}]};
  a.components[0].x=100;assert.equal(verifyRouteApplication(b,a,plan).ok,true);
  a.vias[0].holeDiameter=10;assert.equal(verifyRouteApplication(b,a,plan).ok,false);
  a.vias[0].holeDiameter=12;a.lines[0].w=6;assert.equal(verifyRouteApplication(b,a,plan).ok,false);
});
test('native via serialization tolerance accepts 24.02/12.01 read back as 24/12 but rejects moved or resized vias',()=>{
  const b=before(),base={...route.lines[0]};
  const desired={net:'N',x:200,y:200,diameter:24.02,holeDiameter:12.01};
  const p={planHash:'h',route:{lines:[base],vias:[desired]}};
  const a={...structuredClone(b),lines:[{id:'l',...base}],vias:[{id:'v',...desired,diameter:24,holeDiameter:12}]};
  assert.equal(verifyRouteApplication(b,a,p).ok,true);
  a.vias[0].x+=1;assert.equal(verifyRouteApplication(b,a,p).ok,false);
  a.vias[0].x=200;a.vias[0].diameter=22;assert.equal(verifyRouteApplication(b,a,p).ok,false);
});
test('via-only intermediate state cannot be committed as a complete route',()=>{
  const b=before(),a={...b,vias:[{id:'v',...route.vias[0]}]};
  assert.equal(verifyRouteApplication(b,a,plan).ok,false);
  assert.equal(verifyRouteApplication(b,a,plan,{linesPending:true}).ok,true);
  a.components=[{...b.components[0],ref:'FOREIGN'}];assert.equal(verifyRouteApplication(b,a,plan,{linesPending:true}).ok,false);
});
test('routing input preserves source roles and explicit ground reservations, and rejects existing copper',()=>{
  const components=['R1','R2'].map(ref=>({ref,part:'R'}));
  const pads=components.flatMap((c,i)=>[1,2].map(num=>({ref:c.ref,num:String(num),k:c.ref+':'+num,net:num===1?'S':'RETURN',
    x:100+i*400,y:100+num*40,hw:10,hh:15,ang:0,shape:'RECT',layer:1,multi:true})));
  const pcb={layers:4,gndByPour:true,groundNets:['RETURN'],powerNets:[],connectors:[],signalWidthMil:8,
    outline:[0,0,'L',1000,0,1000,1000,0,1000,0,0]};
  const circuit={components,pcb,nets:[{name:'S',pins:['R1.1','R2.1']},{name:'RETURN',pins:['R1.2','R2.2']}]};
  const raw={pads,copperLayers:[1,2,15,16],lines:[],vias:[],pours:[],solidFills:[],docs:[{docType:'PCB',recs:components.map((c,i)=>({type:'COMPONENT',id:c.ref,body:{x:100+i*400,y:100,angle:0,layerId:1,attrs:{Designator:c.ref}}}))}]};
  const args=routingInput(raw,circuit);assert.equal(args.groundNet,'RETURN');assert.equal(args.copperLayers,4);
  assert.deepEqual(args.signalNets.map(n=>n.name),['S']);assert.equal(args.netWidths.S,8);
  assert.throws(()=>routingInput({...raw,lines:[{}]},circuit),/无铜箔/);
});

test('closed exact copper receives only signal nets actually present in the route line set',()=>{
  const p={planHash:'h',route:{lines:[{net:'S',layer:1,x1:100,y1:100,x2:200,y2:100,w:8}],vias:[]},
    args:{nets:[{name:'GND',pins:[]},{name:'S',pins:['R1.1','R2.1']},{name:'SPARE',pins:['R1.2','R2.2']}],groundNet:'GND'}};
  assert.deepEqual(routeSignalNetNames(p),['S']);
});

test('route quantization rejects zero-length native LINE candidates before write',()=>{
  const bad={net:'S',layer:1,x1:100,y1:100,x2:100.000001,y2:100,w:8};
  const good={net:'S',layer:1,x1:100,y1:100,x2:101,y2:100,w:8};
  assert.equal(degenerateRouteLines([bad,good]).length,1);
  assert.equal(degenerateRouteLines([good]).length,0);
});

test('route verification accepts native collinear merge only when union covers the planned copper',()=>{
  const b=before();
  const p={planHash:'h',route:{lines:[
    {net:'N',layer:1,x1:100,y1:200,x2:150,y2:200,w:8},
    {net:'N',layer:1,x1:150,y1:200,x2:200,y2:200,w:8}],vias:[{net:'N',x:200,y:200,diameter:24,holeDiameter:12}]}};
  const a={...structuredClone(b),lines:[{id:'merged',net:'N',layer:1,x1:100,y1:200,x2:200,y2:200,w:8}],vias:[{id:'v',...p.route.vias[0]}]};
  assert.equal(verifyRouteApplication(b,a,p).ok,true);
  a.lines[0].x2=210;assert.equal(verifyRouteApplication(b,a,p).ok,false);
});

test('strict route proof rejects an unconnected sub-0.1mil planned segment even if it touches a wide trace',()=>{
  const b=before();
  const p={planHash:'h',route:{lines:[{net:'N',layer:1,x1:100,y1:200,x2:200,y2:200,w:8},{net:'N',layer:1,x1:200,y1:200,x2:200.05,y2:200,w:8}],vias:[{net:'N',x:200,y:200,diameter:24,holeDiameter:12}]}};
  const a={...structuredClone(b),lines:[{id:'l',net:'N',layer:1,x1:100,y1:200,x2:200,y2:200,w:8}],vias:[{id:'v',...p.route.vias[0]}]};
  assert.equal(verifyRouteApplication(b,a,p).ok,false);
  const q={planHash:'h',route:{lines:[{net:'N',layer:1,x1:100,y1:200,x2:200,y2:200,w:8},{net:'N',layer:1,x1:200,y1:200,x2:200.05,y2:200,w:8}],vias:[{net:'N',x:200.05,y:200,diameter:24,holeDiameter:12}]}};
  const c={...structuredClone(b),lines:[{id:'l',net:'N',layer:1,x1:100,y1:200,x2:200.05,y2:200,w:8}],vias:[{id:'v',...q.route.vias[0]}]};
  assert.equal(verifyRouteApplication(b,c,q).ok,true);
});
