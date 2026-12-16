import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {rec} from '../p2-lib.mjs';
import {nativePcbGeometry} from '../pcb-native-geometry.mjs';
import {nativeTeardrops} from '../pcb-plane.mjs';
import {junctionTeardropCoverage} from '../pcb-detail-quality.mjs';
import {buildRequiredPcbPolicy,verifyRequiredPcbQuality,verifyRequiredPcbFile,objectHash,sha256,planRequiredTeardrops,planRequiredGroundStitches} from '../pcb-required-quality.mjs';
import {copyProject} from '../../../../scripts/run-eda.mjs';
import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';

function fixture({layers=[1,2],rename=false,transform=false}={}){
  const ground=rename?'RETURN':'GND',power=rename?'SUPPLY':'VCC',signal=rename?'DATA':'N';
  const c={components:[],nets:[],pcb:{layers:layers.length,groundNets:[ground],powerNets:[{name:power,widthMil:20}],netRoles:{[ground]:'ground',[power]:'power'}}};
  const d={pads:[],lines:[],vias:[],tears:[],solidFills:[],pours:[],fills:[],unsupportedCopper:[],copperLayers:layers};
  for(const [i,net] of [signal,power,ground].entries()){
    const pins=[];
    for(let j=0;j<2;j++){
      const ref=rename?`CUSTOM_${i}_${j}`:`U${i*2+j+1}`;pins.push(ref+'.1');c.components.push({ref});
      d.pads.push({id:ref+'p',ref,num:'1',k:ref+':1',net,x:j*100,y:i*100,hw:20,hh:20,ang:0,shape:'RECT',multi:true,through:false,layer:1});
    }
    c.nets.push({name:net,pins});
    if(i<2)d.lines.push({id:'line'+i,net,layer:1,x1:0,y1:i*100,x2:100,y2:i*100,w:i?20:8});
  }
  for(const layer of layers){const id='pour'+layer;
    d.pours.push({id,netName:ground,layerId:layer,keepIsland:false,pourType:{pourType:'SOLID'}});
    d.fills.push({id:'filled'+layer,pourId:id,pourFill:[{fill:true,path:[[-50,-50,'L',150,-50,150,250,-50,250,-50,-50]]}]});
  }
  const plan=nativeTeardrops(d);assert.equal(plan.ok,true);
  d.solidFills=plan.tears.map((t,i)=>({id:'tear'+i,net:t.net,layer:t.layer,source:'FILL',fillStyle:'SOLID',path:[t.path]}));
  if(transform){
    for(const p of d.pads){const x=p.x;p.x=300-p.y;p.y=x-500;p.ang+=90;}
    for(const l of d.lines){const x1=l.x1,x2=l.x2;l.x1=300-l.y1;l.y1=x1-500;l.x2=300-l.y2;l.y2=x2-500;}
    for(const f of d.solidFills)for(const p of f.path){for(let i=0;i<p.length;){if(typeof p[i]!=='number'){i++;continue;}const x=p[i],y=p[i+1];p[i]=300-y;p[i+1]=x-500;i+=2;}}
  }
  const cold={pcb:{drcPassed:true,drcCount:0,copperLayers:layers.length,ground:layers.map(layer=>({id:'pour'+layer,net:ground,layer,fillCount:1}))}};
  return {d,c,cold};
}
const verify=f=>verifyRequiredPcbQuality(f.d,f.c,{cold:f.cold});
const check=(report,rule)=>report.checks.find(c=>c.rule.startsWith(rule));

test('candidate selection shares a proven taper across split exits and preserves every direction/layer',()=>{
  const raw={pads:[],lines:[
    {id:'first',net:'N',layer:1,x1:0,y1:0,x2:14,y2:0,w:8},
    {id:'second',net:'N',layer:1,x1:14,y1:0,x2:60,y2:0,w:8},
    {id:'branch',net:'N',layer:1,x1:0,y1:0,x2:0,y2:60,w:8},
    {id:'lower',net:'N',layer:2,x1:0,y1:0,x2:60,y2:0,w:8}],
    vias:[{id:'via',net:'N',x:0,y:0,diameter:24,holeDiameter:12}],tears:[],solidFills:[]};
  const circuit={nets:[{name:'N',pins:[]}],pcb:{groundNets:[]}},before=structuredClone(raw);
  const plan=planRequiredTeardrops(raw,circuit);
  assert.equal(plan.ok,true,JSON.stringify(plan.missing));
  assert.equal(plan.selection.generated,4);assert.equal(plan.tears.length,3);
  const fills=plan.tears.map((t,i)=>({...t,id:'fill'+i,source:'FILL',fillStyle:'SOLID'}));
  assert.equal(junctionTeardropCoverage(raw,fills).ok,true);
  for(let i=0;i<fills.length;i++)assert.equal(junctionTeardropCoverage(raw,fills.filter((_,j)=>i!==j)).ok,false);
  const repeated=planRequiredTeardrops({...raw,solidFills:fills},circuit);
  assert.equal(repeated.ok,true);assert.equal(repeated.tears.length,0);
  assert.equal(repeated.selection.existingCovered,4);
  const corrupted=fills.map(f=>({...f,net:'OTHER'}));
  assert.equal(planRequiredTeardrops({...raw,solidFills:corrupted},circuit).ok,false);
  assert.deepEqual(raw,before);
});

test('same logical pin on separate physical pads remains separately bound and covered',()=>{
  const raw={pads:[0,200].map((y,i)=>({id:'physical-'+i,k:'PORT:1',ref:'PORT',num:'1',net:'N',
    x:60.433,y:700+y,hw:33.4645,hh:33.4645,ang:0,shape:'ELLIPSE',multi:true,through:true,layer:12})),
    lines:[{id:'track',net:'N',layer:1,x1:60.4,y1:700,x2:60.4,y2:900,w:20}],
    vias:[],tears:[],solidFills:[]};
  const circuit={nets:[{name:'N',pins:['PORT.1']}],pcb:{groundNets:[]}};
  const plan=planRequiredTeardrops(raw,circuit);
  assert.equal(plan.ok,true,JSON.stringify(plan.missing));assert.equal(plan.tears.length,2);
  assert.deepEqual(new Set(plan.tears.map(t=>t.jointId)),new Set(['physical-0','physical-1']));
  const fills=plan.tears.map(t=>({...t,source:'FILL'}));
  assert.equal(junctionTeardropCoverage(raw,fills).ok,true);
  assert.equal(junctionTeardropCoverage(raw,fills.slice(0,1)).ok,false);
  raw.pads.forEach(p=>delete p.id);
  assert.throws(()=>planRequiredTeardrops(raw,circuit),/identity is not unique/);
});

test('正例：双层/四层、非数字位号与任意地/电源名、几何旋转平移共用验收器',()=>{
  for(const layers of [[1,2],[1,2,15,16]])for(const rename of [false,true])for(const transform of [false,true]){
    const f=fixture({layers,rename,transform});f.d.pads.reverse();f.c.nets.reverse();
    const r=verify(f);assert.equal(r.ok,true,JSON.stringify(r.checks));assert.equal(check(r,'TEARDROP').coveragePct,100);
  }
});
test('故障注入：删一个或全部泪滴、放远处同网任意FILL、空覆盖报表不能通过',()=>{
  const f=fixture();f.d.solidFills.pop();assert.equal(check(verify(f),'TEARDROP').status,'FAIL');
  f.d.solidFills=[];f.d.teardrops={coveragePct:100};assert.equal(verify(f).ok,false);
  f.d.solidFills=[{id:'fake',source:'FILL',fillStyle:'SOLID',net:'N',layer:1,path:[[300,300,'L',320,300,320,320,300,320,300,300]]}];
  assert.equal(check(verify(f),'TEARDROP').covered,0);
});
test('故障注入：DRC为零也拒绝一段违规GND线与一段窄电源线',()=>{
  const f=fixture();f.d.lines.push({id:'bad-ground',net:'GND',layer:1,x1:0,y1:200,x2:100,y2:200,w:8});
  assert.equal(check(verify(f),'GROUND_NO_TRACKS').status,'FAIL');
  const p=fixture();p.d.lines.find(l=>l.net==='VCC').w=19;assert.equal(check(verify(p),'POWER_WIDTH').status,'FAIL');
});
test('信号线的项目目标宽度也逐段验收，不能靠电源加粗或DRC零错误掩盖',()=>{
  const f=fixture();f.c.pcb.netWidths={N:12};
  assert.equal(check(verify(f),'ROUTED_TARGET_WIDTHS').status,'FAIL');
  f.d.lines.find(l=>l.net==='N').w=12;
  const plan=nativeTeardrops({...f.d,solidFills:[]});assert.equal(plan.ok,true);
  f.d.solidFills=plan.tears.map((t,i)=>({id:'newtear'+i,net:t.net,layer:t.layer,source:'FILL',fillStyle:'SOLID',path:[t.path]}));
  assert.equal(verify(f).ok,true,JSON.stringify(verify(f).checks));
});
test('故障注入：缺冷开/原生填充/对应关系、空填充、幽灵内层均阻断',()=>{
  for(const mutate of [f=>delete f.cold,f=>f.d.fills.pop(),f=>f.d.fills[0].pourId='wrong',f=>f.d.fills[0].pourFill=[],
    f=>f.d.fills[0].pourFill[0].path=[[]],f=>f.d.lines[0].layer=15,f=>delete f.d.solidFills]){
    const f=fixture();mutate(f);assert.equal(verify(f).ok,false);
  }
});
test('故障注入：错误网/层、退化路径和不支持的铜形不能冒充泪滴',()=>{
  for(const mutate of [f=>f.d.solidFills[0].net='VCC',f=>f.d.solidFills[0].layer=2,
    f=>f.d.solidFills[0].path=[[0,0,'L',0,0,0,0]],f=>f.d.solidFills[0].path=[[0,0,'ARC',90,20,0]]]){
    const f=fixture();mutate(f);assert.equal(verify(f).ok,false);
  }
});
test('覆盖焊盘和走线的大矩形铜皮不等于渐缩泪滴',()=>{
  const f=fixture();f.d.solidFills[0].path=[[-5,-15,'L',40,-15,40,15,-5,15,-5,-15]];
  assert.equal(check(verify(f),'TEARDROP').status,'FAIL');
});
test('没有适用交界必须能从几何证明，缺几何不能返回100%',()=>{
  const f=fixture();f.d.lines.forEach(l=>l.w=40);f.d.solidFills=[];
  const r=verify(f);assert.equal(r.ok,true,JSON.stringify(r));assert.equal(check(r,'TEARDROP').coveragePct,null);
  assert.equal(verifyRequiredPcbQuality({},f.c).ok,false);
  f.c.pcb.layoutOnly=true;assert.equal(verify(f).status,'NOT_APPLICABLE');assert.equal(verify(f).ok,false);
});
test('铜层ARC等尚无独立验证器的图元不能隐身绕过地线限制',()=>{
  const f=fixture();f.d.unsupportedCopper=[{id:'arc-ground',type:'ARC',net:'GND',layer:1}];
  assert.equal(check(verify(f),'SUPPORTED_COPPER').status,'NOT_VERIFIED');
});
test('角色由逐引脚映射绑定自动网络名；不同输入网络合并时阻断',()=>{
  const f=fixture({rename:true});for(const p of f.d.pads)if(p.net==='SUPPLY')p.net='$1N7';
  for(const l of f.d.lines)if(l.net==='SUPPLY')l.net='$1N7';for(const t of f.d.solidFills)if(t.net==='SUPPLY')t.net='$1N7';
  assert.equal(verify(f).ok,true,JSON.stringify(verify(f)));
  f.d.pads[0].net='RETURN';assert.equal(check(verify(f),'NET_ROLE_BINDING').status,'NOT_VERIFIED');
});
test('收颈必须限定焊盘/层/最小宽度/空间/累计长度，旧neckMaxMil不能豁免',()=>{
  const f=fixture();f.d.lines[1]={...f.d.lines[1],x2:10,w:8};
  f.c.pcb.powerNets[0].neckMaxMil=100;assert.equal(check(verify(f),'POWER_WIDTH').status,'NOT_VERIFIED');
  f.c.pcb.powerNets[0].neckExceptions=[{pad:'U3.1',layer:1,minWidthMil:8,maxDistanceMil:12,maxLengthMil:10,reason:'焊盘逃线'}];
  assert.equal(check(verify(f),'POWER_WIDTH').status,'PASS');
  assert.equal(check(verifyProjectConstraints(f.d,f.c),'POWER_WIDTH').status,'PASS');
  f.d.lines[1].x1=50;f.d.lines[1].x2=60;assert.equal(check(verify(f),'POWER_WIDTH').status,'FAIL');
  assert.equal(check(verifyProjectConstraints(f.d,f.c),'POWER_WIDTH').status,'FAIL');
});
test('被净空挡住的交界仍然必需，生成计划不能只统计安全子集',()=>{
  const f=fixture();f.d.solidFills=[];
  f.d.lines.push({id:'obstacle',net:'OTHER',layer:1,x1:20,y1:5,x2:80,y2:5,w:5});
  const p=planRequiredTeardrops(f.d,f.c);assert.equal(p.ok,false);assert.ok(p.missing.length);
});
test('缝合孔按实际地网角色和孔/板边净空生成，不用异形框包围盒猜测',()=>{
  const f=fixture({rename:true});f.c.pcb.outline=[-100,-100,'L',300,-100,300,400,-100,400,-100,-100];
  const p=planRequiredGroundStitches(f.d,f.c);assert.equal(p.ok,true);assert.ok(p.vias.length);
  assert.ok(p.vias.every(v=>v.net==='RETURN' && v.holeDiameter>=12.01 && v.diameter>v.holeDiameter));
  f.d.vias=p.vias;assert.equal(planRequiredGroundStitches(f.d,f.c).vias.length,0);
  f.c.pcb.outline=[0,0,'L',200,0,100,100,0,0];assert.equal(planRequiredGroundStitches(f.d,f.c).ok,false);
});

function nativeFixture(file,f){
  let t=1;const rows=[rec('DOCHEAD',t++,'head',{docType:'PCB',uuid:'pcb'})];
  for(const layer of f.d.copperLayers)rows.push(rec('LAYER',t++,'["LAYER",'+layer+']',{layerId:layer,layerType:layer===1?'TOP':layer===2?'BOTTOM':'SIGNAL',use:true}));
  for(const p of f.d.pads){rows.push(rec('COMPONENT',t++,p.ref,{x:p.x,y:p.y,angle:p.ang,layerId:p.layer,attrs:{Designator:p.ref,Footprint:'fp'}}));rows.push(rec('PAD_NET',t++,JSON.stringify(['PAD_NET',p.ref,'1','p']),{padNet:p.net}));}
  for(const l of f.d.lines)rows.push(rec('LINE',t++,l.id,{netName:l.net,layerId:l.layer,startX:l.x1,startY:l.y1,endX:l.x2,endY:l.y2,width:l.w}));
  for(const p of f.d.pours)rows.push(rec('POUR',t++,p.id,p));
  for(const p of f.d.fills)rows.push(rec('POURED',t++,JSON.stringify(['POURED',p.pourId]),p));
  for(const p of f.d.solidFills)rows.push(rec('FILL',t++,p.id,{netName:p.net,layerId:p.layer,fillStyle:p.fillStyle,path:p.path}));
  rows.push(rec('DOCHEAD',t++,'fp-head',{docType:'FOOTPRINT',uuid:'fp'}),rec('PAD',t++,'p',{num:'1',layerId:1,centerX:0,centerY:0,padAngle:0,specialPad:[],defaultPad:{padType:'RECT',width:40,height:40}}));
  fs.writeFileSync(file,rows.join('\n'),'utf8');
}
test('原生丝印FILL不冒充铜箔；更深的未启用SIGNAL层不能藏走线',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-required-')),file=path.join(dir,'Board.epcb2'),f=fixture();
  try{
    nativeFixture(file,f);
    const insert=(records)=>{const rows=fs.readFileSync(file,'utf8').split('\n'),i=rows.findIndex(r=>r.includes('"docType":"FOOTPRINT"'));assert.ok(i>0);rows.splice(i,0,...records);fs.writeFileSync(file,rows.join('\n'),'utf8');};
    insert([rec('FILL',901,'silk-logo',{layerId:3,fillStyle:'SOLID',path:[[0,0,'ARC',90,10,10]]})]);
    assert.equal(verifyRequiredPcbQuality(nativePcbGeometry(file),f.c,{cold:f.cold}).ok,true);
    insert([rec('LAYER',902,'["LAYER",17]',{layerId:17,layerType:'SIGNAL',use:false}),rec('LINE',903,'ghost',{layerId:17,netName:'N',startX:0,startY:0,endX:100,endY:0,width:8})]);
    assert.equal(check(verifyRequiredPcbQuality(nativePcbGeometry(file),f.c,{cold:f.cold}),'COPPER_ON_ACTIVE_LAYERS').status,'FAIL');
    fs.appendFileSync(file,'\n'+rec('DOCHEAD',904,'other',{docType:'PCB',uuid:'other-pcb'}));
    assert.throws(()=>nativePcbGeometry(file),/多个PCB主文档/);
  }finally{assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('pcb-required-'));fs.rmSync(dir,{recursive:true,force:true});}
});
test('完整原生文件：证据哈希绑定；改铜/改输入/缺绑定均阻断正式交付',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-required-')),source=path.join(tmp,'source'),evidence=path.join(tmp,'evidence');
  fs.mkdirSync(path.join(source,'pcb'),{recursive:true});fs.mkdirSync(evidence);
  const file=path.join(source,'pcb','Board.epcb2'),f=fixture();nativeFixture(file,f);fs.writeFileSync(path.join(source,'demo.eprj3'),'{}');
  const binding={pcbSha256:sha256(fs.readFileSync(file)),coldEvidenceSha256:objectHash(f.cold),inputSha256:objectHash(f.c),contractSha256:objectHash(buildRequiredPcbPolicy(f.c))};
  fs.writeFileSync(path.join(evidence,'cold-verification.json'),JSON.stringify({value:f.cold}));fs.writeFileSync(path.join(evidence,'cold-artifact-binding.json'),JSON.stringify(binding));
  try{
    const data=nativePcbGeometry(file);assert.equal(data.solidFills.length,4);assert.equal(data.fills[0].pourId,'pour1');
    const report=verifyRequiredPcbFile(file,f.c,{cold:f.cold,coldBinding:binding});assert.equal(report.ok,true,JSON.stringify(report));
    assert.equal(verifyRequiredPcbFile(file,f.c,{cold:f.cold}).ok,false);
    assert.equal(verifyRequiredPcbFile(file,{...f.c,name:'changed'},{cold:f.cold,coldBinding:binding}).ok,false);
    const target=path.join(tmp,'good');const gates={requiredQuality:report};
    assert.ok(copyProject(source,target,'demo',{circuit:f.c,evidence,gates}).length);assert.ok(fs.existsSync(target));
    f.d.lines[1].w=5;nativeFixture(file,f);const bad=path.join(tmp,'bad');
    assert.throws(()=>copyProject(source,bad,'demo',{circuit:f.c,evidence,gates}),/禁止创建交付目录/);assert.equal(fs.existsSync(bad),false);
    assert.throws(()=>copyProject(source,bad,'demo'),/独立验收/);
  }finally{assert.equal(path.dirname(path.resolve(tmp)),path.resolve(os.tmpdir()));assert.ok(path.basename(tmp).startsWith('pcb-required-'));fs.rmSync(tmp,{recursive:true,force:true});}
});
