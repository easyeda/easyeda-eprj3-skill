import test from 'node:test';import assert from 'node:assert/strict';
import {groundAccessOptions,planGroundAccess,verifyGroundAccess,groundCorridorFits,groundAccessSignature} from '../pcb-ground-access.mjs';
import {planPowerEscapes} from '../pcb-power-escape.mjs';import {planSignalEscapes} from '../pcb-signal-escape.mjs';
import {assessRoute,routeWithRepair} from '../pcb-route-repair.mjs';import {padDist} from '../p2-pcbmaze.mjs';
import {planPlacementEscapes} from '../pcb-placement-escapes.mjs';import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';
const config={widthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:16};
const pad=(k,net,x,y,layer=1)=>({k,ref:k.split(':')[0],num:'1',net,x,y,rx:x,ry:y,layer,through:false,shape:'RECT',hw:15,hh:15,ang:0,multi:true});
function fixture(){const pads=[pad('IO_A:1','DATA',40,200),pad('IO_B:1','DATA',360,200),pad('G_A:1','RETURN',120,80),pad('G_B:1','RETURN',280,80)];return {pads,nets:[{name:'DATA',pins:['IO_A:1','IO_B:1']},{name:'RETURN',pins:[]}],groundNet:'RETURN',groundLayer:15,copperLayers:2,netWidths:{DATA:8},bounds:{minX:0,minY:0,maxX:400,maxY:300},outlineSegs:[],groundAccess:{...config}};}
const planned=a=>{const p=planPowerEscapes(a),s=planSignalEscapes(a,p);return planGroundAccess(a,{lines:[...p.lines,...s.lines],vias:[...p.vias,...s.vias],reservations:s.reservations});};
test('铺铜通道使用铜区到焊盘和过孔的实际间距，不沿用导线净空',()=>{
 const l={net:'RETURN',layer:1,w:8,x1:20,y1:20,x2:100,y2:20},ctx={lines:[],vias:[],outlineSegs:[],pads:[{...pad('FOREIGN:1','DATA',60,35),hw:2,hh:2}]};
 assert.equal(groundCorridorFits([l],ctx),false);
 ctx.pads[0].y=40;assert.equal(groundCorridorFits([l],ctx),true);
 ctx.pads=[];ctx.vias=[{net:'DATA',x:60,y:44,diameter:24.02,holeDiameter:12.01}];assert.equal(groundCorridorFits([l],ctx),false);
});
test('地接入配置须显式声明距离和铜宽，未知字段及非法网型拒绝',()=>{
 assert.deepEqual(groundAccessOptions(),{enabled:false});assert.deepEqual(groundAccessOptions(false),{enabled:false});
 for(const x of [true,{}, {...config,widthMil:1},{...config,minExtensionMil:0},{...config,maxExtensionMil:1},{...config,stepMil:.01},{...config,ignoreMissing:true}])assert.throws(()=>groundAccessOptions(x));
 const a=fixture();a.nets.find(n=>n.name==='RETURN').pins=['G_A:1','G_B:1'];assert.throws(()=>planned(a),/铺铜/);
});
test('地孔在贴片铜外，真实接入通道只预留，不生成普通GND线',()=>{
 const a=fixture(),before=JSON.stringify(a),p=planned(a);assert.equal(JSON.stringify(a),before);assert.equal(p.unplanned.length,0);assert.equal(p.vias.length,2);
 for(const x of p.access){const pad=a.pads.find(p=>p.k===x.pad);assert.ok(padDist(x.via.x,x.via.y,pad)>x.via.holeDiameter/2);assert.ok(x.parts.every(l=>l.net==='RETURN'&&l.layer===pad.layer&&l.w===8));}
 assert.equal(verifyGroundAccess(p,{lines:[],vias:p.vias},a).ok,true);
});
test('器件改名、旋转及底层地盘仍按实际铜形规划',()=>{
 const a=fixture();for(const p of a.pads.filter(p=>p.net==='RETURN')){p.ref='GROUND_'+p.ref;p.k=p.ref+':1';p.ang=45;p.layer=2;}
 const p=planned(a);assert.equal(p.unplanned.length,0);assert.ok(p.lines.every(l=>l.layer===2));assert.ok(p.access.every(x=>x.pad.startsWith('GROUND_')));
});
test('地孔遗漏或移动、侵占预留通道、普通地线及计划篡改都不能通过',()=>{
 const a=fixture(),p=planned(a),v=p.vias[0],l=p.lines[0];assert.equal(verifyGroundAccess(p,{lines:[],vias:p.vias.slice(1)},a).ok,false);
 assert.equal(verifyGroundAccess(p,{lines:[],vias:[{...v,x:v.x+1},...p.vias.slice(1)]},a).ok,false);
 assert.equal(verifyGroundAccess(p,{lines:[{...l,net:'DATA'}],vias:p.vias},a).ok,false);
 assert.equal(verifyGroundAccess(p,{lines:[l],vias:p.vias},a).ok,false);
 assert.equal(verifyGroundAccess({...p,signature:'wrong'},{lines:[],vias:p.vias},a).ok,false);
});
test('所有地出口被物理障碍包围时显式失败，正式路由不能继续',()=>{
 const a=fixture();a.pads.push({...pad('BLOCK:1','OTHER',120,80),hw:140,hh:140,through:true});const p=planned(a);assert.ok(p.unplanned.length);
 assert.throws(()=>routeWithRepair(a,{timeBudgetMs:1000}),/地接入不可实现/);
});
test('正式路由保留接入孔并独立复验；计划不一致和缺失计划拒绝',()=>{
 const a=fixture(),p=planned(a),r=routeWithRepair({...a,groundAccessPlan:p},{timeBudgetMs:2000,maxAttempts:1});assert.equal(r.report.repair.ok,true,JSON.stringify(r.report));
 assert.equal(r.lines.some(l=>l.net==='RETURN'),false);assert.equal(verifyGroundAccess(p,r,a).ok,true);
 assert.throws(()=>routeWithRepair({...a,groundAccessPlan:{signature:'wrong'}},{timeBudgetMs:1000}),/地接入计划不一致/);
 assert.ok(assessRoute(a,r).violations.some(v=>v.rule==='UNVERIFIED_GEOMETRY'));
});
test('布局只证明接入可行；实际工程还必须读回真实地孔和通道',()=>{
 const a=fixture(),outline=[0,0,'L',400,0,400,300,0,300,0,0],c={components:a.pads.map(p=>({ref:p.ref})),nets:[{name:'DATA',pins:['IO_A.1','IO_B.1']},{name:'RETURN',pins:['G_A.1','G_B.1']}],pcb:{layers:2,outline,groundNets:['RETURN'],groundAccess:config,layoutOnly:true}},data={pads:a.pads,lines:[],vias:[],docs:[{docType:'PCB',recs:a.pads.map(p=>({type:'COMPONENT',id:p.ref,body:{attrs:{Designator:p.ref,Footprint:'ground-access-fixture'},x:p.x,y:p.y,angle:0,layerId:p.layer}}))},{docType:'FOOTPRINT',meta:{uuid:'ground-access-fixture'},recs:[]}]};
 const p=planPlacementEscapes(data,c);assert.equal(p.ok,true);assert.equal(verifyProjectConstraints(data,c).checks.find(x=>x.rule==='GROUND_ACCESS_READINESS').status,'PASS');
 c.pcb.layoutOnly=false;assert.equal(verifyProjectConstraints(data,c).checks.find(x=>x.rule==='GROUND_ACCESS').status,'FAIL');data.vias=p.report.groundAccess.vias;assert.equal(verifyProjectConstraints(data,c).checks.find(x=>x.rule==='GROUND_ACCESS').status,'PASS');
});
test('embedded footprint edges move ground access to a legal barrel, landing and pour corridor',()=>{
 const a=fixture();a.pads=[pad('G_A:1','RETURN',200,150)];a.nets=[{name:'RETURN',pins:[]}];
 const old=planGroundAccess(a),v=old.vias[0];
 a.footprintBoundaries={ok:true,unit:'mil',items:[{id:'connector-edge',componentId:'connector',segments:[{x1:v.x+18,y1:v.y-20,x2:v.x+18,y2:v.y+20}]}]};
 assert.equal(groundCorridorFits(old.lines,{...a,lines:[],vias:old.vias}),true,'the narrow corridor alone misses the via edge conflict');
 const stale=verifyGroundAccess(old,{lines:[],vias:old.vias},a);
 assert.equal(stale.ok,false);assert.ok(stale.violations.some(v=>v.reason==='GROUND_VIA_FOOTPRINT_CLEARANCE'));
 const replanned=planGroundAccess(a);assert.equal(replanned.unplanned.length,0);assert.notDeepEqual(replanned.vias,old.vias);
 assert.equal(verifyGroundAccess(replanned,{lines:[],vias:replanned.vias},a).ok,true);
});
test('ground access revalidation checks the full landing halo beyond a clear barrel',()=>{
 const a=fixture();a.pads=[pad('G_A:1','RETURN',200,150)];a.nets=[{name:'RETURN',pins:[]}];
 const p=planGroundAccess(a),v=p.vias[0];
 a.footprintBoundaries={ok:true,unit:'mil',items:[{id:'connector-edge',segments:[{x1:v.x+25,y1:v.y-20,x2:v.x+25,y2:v.y+20}]}]};
 assert.equal(groundCorridorFits(p.lines,{...a,lines:[],vias:p.vias}),true);
 const proof=verifyGroundAccess(p,{lines:[],vias:p.vias},a);
 assert.equal(proof.ok,false);assert.ok(proof.violations.some(v=>v.reason==='GROUND_VIA_LANDING_BLOCKED'));
 assert.ok(!proof.violations.some(v=>v.reason==='GROUND_VIA_FOOTPRINT_CLEARANCE'),'barrel clearance remains valid');
});
test('unverified footprint sources cannot create or validate a ground access plan',()=>{
 const a=fixture(),p=planGroundAccess(a);
 a.footprintBoundaries={ok:false,unit:'mil',items:[],reason:'missing native footprint source'};
 assert.equal(planGroundAccess(a).unplanned.length,2);
 assert.equal(verifyGroundAccess(p,{lines:[],vias:p.vias},a).ok,false);
});
test('保留的地接入计划可复验；重新签名的空计划、断路径和改网也不能通过',()=>{
 const a=fixture(),p=planned(a),c={components:a.pads.map(p=>({ref:p.ref})),nets:[{name:'DATA',pins:['IO_A.1','IO_B.1']},{name:'RETURN',pins:['G_A.1','G_B.1']}],pcb:{layers:2,outline:[0,0,'L',400,0,400,300,0,300,0,0],groundNets:['RETURN'],groundAccess:config,connectors:[]}},data={pads:a.pads,lines:[],vias:p.vias};
 const check=plan=>verifyProjectConstraints(data,c,{groundAccessPlan:plan}).checks.find(x=>x.rule==='GROUND_ACCESS');
 assert.equal(check(p).status,'PASS');
 for(const mutate of [q=>q.access=[],q=>q.access[0].parts=[],q=>q.access[0].parts[0].x1+=1,q=>q.access[0].parts.at(-1).x2+=1]){
  const q=structuredClone(p);mutate(q);q.signature=groundAccessSignature(q);assert.equal(check(q).status,'FAIL');
 }
 for(const mutate of [q=>q.enabled=false,q=>q.net='UNRELATED',q=>q.options.widthMil=5]){const q=structuredClone(p);mutate(q);q.signature=groundAccessSignature(q);assert.equal(check(q).status,'NOT_VERIFIED');}
 for(const mutate of [q=>q.net='UNRELATED',q=>q.options.widthMil=5]){const q=structuredClone(p);mutate(q);q.signature=groundAccessSignature(q);assert.ok(assessRoute({...a,groundAccessPlan:q},{lines:[],vias:p.vias,report:{failed:[]}}).violations.some(v=>v.rule==='UNVERIFIED_GEOMETRY'));}
});
