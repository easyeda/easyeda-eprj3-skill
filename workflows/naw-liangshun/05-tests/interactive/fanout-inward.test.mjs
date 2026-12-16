import test from 'node:test';
import assert from 'node:assert/strict';
import {planOutwardFanout,verifyFanoutLines,fanoutInwardBranches,requiredFanoutParts,fanoutSignature} from '../../02-pcb-generator/assets/runtime/scripts/pcb-outward-fanout.mjs';
import {bindFanoutRules,fanoutChecks,fanoutProgress} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

function fixture(angle=0,layer=1){
  const rad=angle*Math.PI/180,rotate=([x,y])=>[800+x*Math.cos(rad)-y*Math.sin(rad),700+x*Math.sin(rad)+y*Math.cos(rad)],ref='RENAMED_Q'+angle,pads=[];
  for(let side=0;side<4;side++)for(let i=0;i<4;i++){
    const n=side*4+i+1,[x,y]=rotate(side<2?[(side?100:-100),-30+i*20]:[-30+i*20,(side===2?-100:100)]);
    pads.push({k:ref+':'+n,ref,num:String(n),net:'ALT_'+angle+'_'+n,x,y,rx:x,ry:y,hw:18,hh:4,
      shape:'RECT',ang:(side<2?0:90)+angle,through:false,layer});
  }
  const options={mode:'outward',minExtensionMil:30,maxExtensionMil:60,stepMil:30,coreRefs:[ref]};
  const args={pads,nets:pads.map(p=>({name:p.net,pins:[p.k,'PEER:'+p.num]})),groundNet:'GROUND_ALT',signalFanout:options,
    clearanceMil:6,edgeClearanceMil:12,defaultWidthMil:8,bounds:{minX:0,minY:0,maxX:1600,maxY:1400}};
  const power={routingPads:pads.map(p=>({...p})),lines:[],vias:[],escapes:[]},full=planOutwardFanout(args,power).fanout;
  assert.equal(full.unplanned.length,0);
  const stem=full.stems[0],plan={...full,stems:[stem]},required=requiredFanoutParts(plan,stem)[0],l=stem.parts[0];
  const len=Math.hypot(l.x2-l.x1,l.y2-l.y1),u=[(l.x2-l.x1)/len,(l.y2-l.y1)/len],v=[-u[1],u[0]];
  const at=(a,b)=>[l.x1+u[0]*a+v[0]*b,l.y1+u[1]*a+v[1]*b];
  const seg=(a,b,L=layer)=>({net:l.net,layer:L,w:8,x1:a[0],y1:a[1],x2:b[0],y2:b[1]});
  return {args,pads,options,stem,plan,required,l,at,seg,layer};
}
for(const angle of [0,45,90,135,180,225,270,315])test('outward topology survives renamed rotated pads '+angle,()=>{
  const {stem,plan,required,l,at,seg,layer}=fixture(angle,angle%90?2:1);
  const n=Math.hypot(required.x2-required.x1,required.y2-required.y1);
  assert.equal(verifyFanoutLines(plan,[required,seg(at(n,0),at(n+20,20))]).ok,true);
  const backwards=seg(at(0,0),at(-40,0));
  const wrong=verifyFanoutLines(plan,[required,backwards]);
  assert.equal(wrong.ok,false);assert.ok(wrong.checks[0].inwardBranches.some(x=>x.reason==='INWARD_FROM_PAD'));
  assert.equal(verifyFanoutLines(plan,[required,seg(at(-10,0),at(-60,0))]).ok,false);
  assert.equal(verifyFanoutLines(plan,[required,seg(at(-10,0),at(-60,0),layer===1?2:1)]).ok,true);
  const p=at(-30,0),via={net:l.net,x:p[0],y:p[1],diameterMil:24,holeMil:12.1};
  assert.equal(verifyFanoutLines(plan,[required],[via]).ok,false);
  assert.equal(verifyFanoutLines({...plan,exceptions:[{pad:stem.pad,reason:'local service'}]},[backwards],[via]).ok,true);
  assert.equal(fanoutInwardBranches({...stem,kind:'POWER_ESCAPE'},[backwards],[via]).length,0);
  const changed=structuredClone(plan);changed.stems[0].coreRegion[0][0]+=1;
  assert.notEqual(fanoutSignature(plan),fanoutSignature(changed));
});
test('a segment crossing the interior fails with both endpoints outside',()=>{
  const {stem,l}=fixture();
  assert.equal(fanoutInwardBranches(stem,[{...l,x1:500,y1:700,x2:1100,y2:700}]).length,1);
  assert.equal(fanoutInwardBranches(stem,[{...l,x1:500,y1:500,x2:1100,y2:500}]).length,0);
  assert.equal(fanoutInwardBranches(stem,[{...l,net:'UNRELATED',x1:750,y1:700,x2:850,y2:700}]).length,0);
});
test('legacy stems still reject direct backwards connections without a hull',()=>{
  const {stem,l,at,seg}=fixture(),legacy={...stem,coreRegion:undefined};
  assert.equal(fanoutInwardBranches(legacy,[seg(at(0,0),at(-40,0))]).length,1);
  assert.equal(fanoutInwardBranches(legacy,[l]).length,0);
});
test('incremental admission and final proof reject the same inward trace',()=>{
  const {args,pads,options,at,seg}=fixture();
  const outline=[0,0,'L',1600,0,1600,1400,0,1400,0,0];
  const peer={k:'PORT:1',ref:'PORT',num:'1',net:pads[0].net,x:200,y:700,rx:200,ry:700,hw:6,hh:6,shape:'RECT',ang:0,layer:1,through:false};
  const data={pads:[...pads,peer],lines:[],vias:[],outline},circuit={components:[{ref:pads[0].ref,part:'synthetic'},{ref:'PORT',part:'synthetic'}],
    nets:pads.map((p,i)=>({name:p.net,pins:[p.k.replace(':','.'),...(!i?['PORT.1']:[])]})),
    pcb:{layers:2,outline,groundNets:[],signalFanout:options,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12}};
  const board={copperLayers:2,outline:{path:outline,bbox:{x0:0,y0:0,x1:1600,y1:1400}},lines:[],vias:[],
    components:[{ref:pads[0].ref,componentId:'synthetic',x:800,y:700,rotationDeg:0,layerId:1,pads:pads.map(p=>({
      padNumber:p.num,net:p.net,x:p.x,y:p.y,w:36,h:8,hw:p.ang===90?4:18,hh:p.ang===90?18:4,rotationDeg:p.ang,layerId:1}))}]};
  const rules=bindFanoutRules(board,buildRules(circuit),data,circuit);
  assert.equal(rules.fanoutBinding.ok,true,JSON.stringify(rules.fanoutBinding));
  const stem=rules.fanoutBinding.plan.stems[0];
  const l=requiredFanoutParts(rules.fanoutBinding.plan,stem)[0],native=q=>({...q,layerId:q.layer,widthMil:q.w});
  const full={...board,lines:[native(l)]},back=native(seg(at(0,0),at(-40,0)));
  assert.ok(fanoutChecks(full,back,rules).some(c=>c.rule==='OUTWARD_FANOUT_INWARD_REENTRY'&&c.status==='FAIL'));
  assert.ok(fanoutProgress({...full,lines:[...full.lines,back]},rules,l.net).missing.some(c=>c.inwardBranches.length));
  const turn=native({...l,x1:l.x2,y1:l.y2,x2:l.x2-20,y2:l.y2+20});
  assert.equal(fanoutChecks(full,turn,rules).some(c=>c.status==='FAIL'),false);
});
