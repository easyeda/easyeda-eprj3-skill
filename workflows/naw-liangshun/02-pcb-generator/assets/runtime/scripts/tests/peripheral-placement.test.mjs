import test from 'node:test';
import assert from 'node:assert/strict';
import {planLayout,predictPlacementGeometry,verifyLayout,verifyPlacementIntent} from '../../workflow/lib/layout-only.mjs';
import {peripheralGroups,validatePlacementOptions} from '../../workflow/lib/peripheral-placement.mjs';

function fixture(edge='min-y'){
 const specs=[['U7','ic',240,200],['KEY_A','button',75,40],['KEY_B','button',75,40],['LIGHT_A','led',35,20],['bias_a','resistor',35,10],['filter_a','capacitor',35,10],['limit_a','resistor',35,10]];
 const components=specs.map(([ref,role])=>({ref,role,part:'fixture',x:0,y:0})),pads=[];
 for(const [ref,,w,h] of specs){const count=ref==='U7'?16:2;for(let i=0;i<count;i++){const x=count===2?(i?1:-1)*(w-10):(i<8?-w:w),y=count===2?0:-h+(i%8)*h*2/7;pads.push({ref,k:ref+':'+(i+1),num:String(i+1),x,y,hw:10,hh:count===2?h:8,ang:0,shape:'RECT',layer:1,through:false});}}
 const nets=[{name:'RESET',pins:['KEY_A.1','bias_a.1','filter_a.1','U7.1']},{name:'LED_CATHODE',pins:['LIGHT_A.2','limit_a.1']},{name:'LED_DRIVE',pins:['limit_a.2','U7.2']},{name:'KEY_IO',pins:['KEY_B.1','U7.3']},{name:'VCC',pins:['bias_a.2','LIGHT_A.1','U7.4']},{name:'GND',pins:['KEY_A.2','KEY_B.2','filter_a.2','U7.5']}];
 for(const p of pads)p.net=nets.find(n=>n.pins.includes(p.ref+'.'+p.num))?.name||'';
 const pcb={outline:[0,0,'L',2400,0,2400,2000,0,2000,0,0],layers:4,componentGapMil:30,placementGridMil:40,positions:{},lockedRefs:[],connectors:[],groundNets:['GND'],peripheralRows:[{refs:['KEY_A','KEY_B','LIGHT_A'],edge,insetMil:60,maxInsetMil:700,gapMil:60,supportGapMil:50,reserveMarginMil:50}]};
 return {circuit:{components,nets,pcb},data:{pads,lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:specs.map(([ref])=>({type:'COMPONENT',body:{x:0,y:0,angle:0,layerId:1,attrs:{Designator:ref}}}))}]}};
}

test('外围模块按真实非电源网络识别配套 RC，保持用户行序且不修改输入',()=>{
 const {circuit,data}=fixture(),before=JSON.stringify({circuit,data}),rows=peripheralGroups(circuit);
 assert.deepEqual(rows[0].groups.map(g=>[g.ref,g.support]),[['KEY_A',['bias_a','filter_a']],['KEY_B',[]],['LIGHT_A',['limit_a']]]);
 const plan=planLayout(data,circuit,{reserveEscapes:false});assert.equal(JSON.stringify({circuit,data}),before);
 assert.ok(plan.placements.slice(-6).every(p=>p.reason.startsWith('peripheral-row:')));
 const native=predictPlacementGeometry(data,plan.positions);assert.equal(verifyLayout(native,circuit).ok,true);
 const proof=verifyPlacementIntent(native,circuit);assert.equal(proof.peripheralRows[0].alignmentSpreadMil,0);
 assert.deepEqual(proof.peripheralRows[0].groups.map(g=>g.ref),['KEY_A','KEY_B','LIGHT_A']);
});

test('四个外围方向均将配套无源器件放在主件朝内一侧',()=>{
 for(const edge of ['min-y','max-y','min-x','max-x']){const {circuit,data}=fixture(edge),plan=planLayout(data,circuit,{reserveEscapes:false}),native=predictPlacementGeometry(data,plan.positions);assert.equal(verifyPlacementIntent(native,circuit).ok,true,edge);}
});

test('外围行早预留、晚落位，主控不能占用交互模块区域',()=>{
 const {circuit,data}=fixture(),plan=planLayout(data,circuit,{reserveEscapes:false}),row=plan.placementIntent.peripheralRows[0],core=plan.placements.find(p=>p.ref==='U7');
 assert.ok(core.box.y0>row.box.y1+row.reserveMarginMil-.1);
 assert.equal(plan.placements[0].ref,'U7');assert.equal(plan.placementIntent.sequence,'RESERVE_PERIPHERALS_PLACE_CORE_THEN_PERIPHERAL_MODULES');
});

test('已有布线的读回仍检查外围行对齐和配套电阻是否被挪散',()=>{
 const {circuit,data}=fixture(),plan=planLayout(data,circuit,{reserveEscapes:false});
 const pos={...plan.positions,LIGHT_A:{...plan.positions.LIGHT_A,y:plan.positions.LIGHT_A.y+100},limit_a:{...plan.positions.limit_a,x:2100}};
 const native=predictPlacementGeometry(data,pos);native.lines=[{net:'LED_DRIVE'}];
 const proof=verifyPlacementIntent(native,circuit);assert.equal(proof.ok,false);assert.ok(proof.violations.some(v=>v.rule==='PERIPHERAL_ALIGNMENT'));assert.ok(proof.violations.some(v=>v.rule==='PERIPHERAL_SUPPORT'));
});

test('多个交互器件共用 RC 时要求显式归属，不按遍历顺序抢占',()=>{
 const {circuit}=fixture();circuit.nets.find(n=>n.name==='RESET').pins.push('KEY_B.1');
 assert.throws(()=>peripheralGroups(circuit),/重复归属/);
 circuit.pcb.peripheralRows[0].supportRefs={KEY_A:['bias_a','filter_a'],KEY_B:[]};assert.equal(peripheralGroups(circuit)[0].groups[1].support.length,0);
});

test('放不下一整行时明确失败，不散放、越界或挪动机械锚点',()=>{
 const {circuit,data}=fixture();circuit.pcb.outline=[0,0,'L',300,0,300,2000,0,2000,0,0];assert.throws(()=>planLayout(data,circuit,{reserveEscapes:false}),/一排放不下/);
 const f=fixture();f.circuit.pcb.lockedRefs=['KEY_A'];f.circuit.pcb.positions.KEY_A=[500,500];assert.throws(()=>validatePlacementOptions(f.circuit),/固定/);
});

test('无效、拼错、重复的外围布局配置在计划阶段拒绝',()=>{
 for(const mutate of [c=>c.pcb.peripheralRows[0].refs.push('MISSING'),c=>c.pcb.peripheralRows[0].insetMil=-1,c=>c.pcb.peripheralRows[0].maxInsetMil=10,c=>c.pcb.peripheralRows[0].supportGpaMil=20,c=>c.pcb.peripheralRows[0].refs.push('KEY_A')]){const {circuit}=fixture();mutate(circuit);assert.throws(()=>validatePlacementOptions(circuit));}
});

test('同侧多行分别预留，后续行不会侵入前一行的额外预留带',()=>{
 const {circuit,data}=fixture(),base=circuit.pcb.peripheralRows[0];
 circuit.pcb.peripheralRows=[{...base,refs:['KEY_A','KEY_B'],reserveMarginMil:120},{...base,refs:['LIGHT_A'],reserveMarginMil:120}];
 const plan=planLayout(data,circuit,{reserveEscapes:false}),rows=plan.placementIntent.peripheralRows;
 assert.equal(rows.length,2);assert.equal(verifyPlacementIntent(predictPlacementGeometry(data,plan.positions),circuit).ok,true);
 assert.ok(rows[1].box.x1<=rows[0].box.x0-119.9||rows[1].box.x0>=rows[0].box.x1+119.9||rows[1].box.y0>=rows[0].box.y1+119.9);
});
