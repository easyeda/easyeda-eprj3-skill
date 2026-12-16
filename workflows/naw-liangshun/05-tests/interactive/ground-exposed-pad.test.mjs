import test from 'node:test';
import assert from 'node:assert/strict';
import {planGroundAccess,verifyGroundAccess,groundAccessSignature,groundAccessOptions} from '../../02-pcb-generator/assets/runtime/scripts/pcb-ground-access.mjs';
const pad=(k,x,y,hw,hh,net='RETURN')=>({k,ref:k.split(':')[0],num:k.split(':')[1],x,y,hw,hh,net,layer:1,ang:0,shape:'RECT'});
const args=()=>({pads:[pad('Q:EP',300,300,40,40),...[-1,1].flatMap(s=>[pad('Q:X'+s,300+s*60,300,8,50,'SIGNAL'),pad('Q:Y'+s,300,300+s*60,50,8,'SIGNAL')])],
 nets:[{name:'RETURN',pins:[]}],groundNet:'RETURN',groundLayer:15,copperLayers:4,bounds:{minX:0,minY:0,maxX:800,maxY:800},groundViaDiameterMil:24,groundViaHoleMil:12,
 groundAccess:{widthMil:8,minExtensionMil:16,maxExtensionMil:80,stepMil:8}});
test('enclosed exposed ground pad needs explicit in-pad authorization and retains proof',()=>{
 const a=args();assert.equal(planGroundAccess(a).unplanned.length,1);
 a.groundAccess.inPadVias=[{pad:'Q:EP',reason:'Filled and capped thermal via process required'}];
 const p=planGroundAccess(a);assert.equal(p.unplanned.length,0);assert.equal(p.access[0].inPad,true);
 assert.equal(verifyGroundAccess(p,{lines:[],vias:p.vias},a).ok,true);
 const forged=structuredClone(p);delete forged.options.inPadVias;forged.signature=groundAccessSignature(forged);
 assert.ok(verifyGroundAccess(forged,{lines:[],vias:forged.vias},a).violations.some(v=>v.reason==='INVALID_IN_PAD_VIA'));
});
test('in-pad authorization cannot name absent, non-ground, through or duplicate pads',()=>{
 for(const key of ['missing','Q:X1']){const a=args();a.groundAccess.inPadVias=[{pad:key,reason:'Explicit'}];assert.throws(()=>planGroundAccess(a),/current physical ground pad/);}
 assert.throws(()=>groundAccessOptions({...args().groundAccess,inPadVias:[{pad:'Q:EP',reason:''}]}));
 assert.throws(()=>groundAccessOptions({...args().groundAccess,inPadVias:[{pad:'Q:EP',reason:'A'},{pad:'Q:EP',reason:'B'}]}));
 const a=args();a.pads[0].through=true;a.groundAccess.inPadVias=[{pad:'Q:EP',reason:'Explicit'}];assert.throws(()=>planGroundAccess(a),/current physical ground pad/);
});
test('adjacent same-net physical pads share one clear via without overlapping drills',()=>{
 const a=args();a.pads=[pad('J:A',200,200,7,20),pad('J:B',212,200,7,20)];
 const p=planGroundAccess(a);assert.equal(p.unplanned.length,0);assert.equal(p.access.length,2);assert.equal(p.vias.length,1);
 assert.equal(verifyGroundAccess(p,{lines:[],vias:p.vias},a).ok,true);
});
test('via-in-pad is refused when pad copper cannot enclose the annular ring',()=>{
 const a=args();a.pads[0].hw=10;a.pads[0].hh=10;a.groundAccess.inPadVias=[{pad:'Q:EP',reason:'Explicit'}];
 assert.ok(planGroundAccess(a).access.every(v=>!v.inPad));
});
