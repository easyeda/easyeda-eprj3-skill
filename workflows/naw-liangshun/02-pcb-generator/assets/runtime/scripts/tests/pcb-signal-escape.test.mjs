import test from 'node:test';
import assert from 'node:assert/strict';
import {planSignalEscapes}from '../pcb-signal-escape.mjs';
import {planPowerEscapes}from '../pcb-power-escape.mjs';
import {copperChangeFits,copperViaFits}from '../p2-pcbmaze.mjs';
function fixture(){
  const pads=Array.from({length:8},(_,i)=>({k:`任意芯片:${i+1}`,ref:'任意芯片',num:String(i+1),net:i===3?'RETURN':`BUS${i}`,x:200.3,y:140.7+i*20,hw:25,hh:5,ang:0,layer:1,shape:'RECT',multi:true}));
  const targets=pads.filter(p=>p.net!=='RETURN').map((p,i)=>({...p,k:`PORT${i}:1`,ref:`PORT${i}`,x:480,y:p.y,hw:15,hh:15,layer:2}));
  const nets=pads.filter(p=>p.net!=='RETURN').map((p,i)=>({name:p.net,pins:[p.k,targets[i].k]}));
  return {pads:[...pads,...targets],nets,netWidths:Object.fromEntries(nets.map(n=>[n.name,8])),outlineSegs:[],bounds:{minX:0,minY:0,maxX:600,maxY:500},gridMil:2,groundNet:'RETURN',copperLayers:4};
}
test('密集焊盘按实测行交替双向逃线，真实孔和目标线宽均通过独立净空复核',()=>{
  for(const rotate of [false,true]){
    const a=fixture();if(rotate){for(const p of a.pads){const x=p.x;p.x=700-p.y;p.y=x;p.ang+=90;}a.bounds={minX:100,minY:0,maxX:700,maxY:600};}
    const before=JSON.stringify(a),s=planSignalEscapes(a,planPowerEscapes(a));
    assert.equal(JSON.stringify(a),before);assert.equal(s.unplanned.length,0);assert.equal(s.escapes.length,8);assert.equal(s.vias.length,7);
    assert.ok(s.lines.every(l=>l.w===8&&l.net!=='RETURN'));assert.ok(s.reservations.every(l=>l.net==='RETURN'));
    assert.ok(copperChangeFits(s.lines,[],{...a,vias:s.vias}));
    for(const v of s.vias)assert.ok(copperViaFits(v,{...a,lines:s.lines,vias:s.vias.filter(q=>q!==v)}));
    for(const e of s.escapes.filter(e=>e.via)){const p=s.routingPads.find(p=>p.k===e.pad);assert.equal(p.anchorOnly,true);assert.equal(p.through,true);assert.ok(s.vias.some(v=>v.x===p.x&&v.y===p.y&&v.net===p.net));}
  }
});
test('受阻出口保留明确诊断，不能偷偷缩线或删除原始物理焊盘',()=>{
  const a=fixture();a.pads.push({k:'W:1',ref:'W',net:'WALL',x:200,y:210,hw:160,hh:180,ang:0,shape:'RECT',layer:1,through:true});
  const s=planSignalEscapes(a,planPowerEscapes(a));assert.ok(s.unplanned.length>=7);assert.equal(s.lines.length,0);
  assert.ok(a.nets.every(n=>s.routingPads.some(p=>p.k===n.pins[0])));
  const wide=fixture();for(const n of wide.nets)wide.netWidths[n.name]=30;
  assert.equal(planSignalEscapes(wide,planPowerEscapes(wide)).lines.length,0);
});

test('另一面挡住常用过孔距离时搜索较短出口，仍按原线宽和真实过孔净空判断',()=>{
  const a=fixture();
  for(const x of [265,289,313,337,361,135,111,87,63,39])a.pads.push({k:'BARRIER:'+x,ref:'BARRIER',num:String(x),net:'BLOCK',x,y:230,hw:2,hh:180,ang:0,shape:'RECT',layer:2});
  const s=planSignalEscapes(a,planPowerEscapes(a));
  assert.equal(s.unplanned.length,0);assert.ok(s.vias.length>0);
  assert.ok(s.escapes.some(e=>e.via&&Math.abs(e.exit[0]-200.3)<65));
  assert.ok(s.lines.every(l=>l.w===8));
  for(const v of s.vias)assert.ok(copperViaFits(v,{...a,lines:s.lines,vias:s.vias.filter(q=>q!==v)}));
});
