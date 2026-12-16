import test from 'node:test';
import assert from 'node:assert/strict';
import {currentPathInventory} from '../../02-pcb-generator/assets/runtime/workflow/lib/current-path-inventory.mjs';
import {isConnectorComponent} from '../../02-pcb-generator/assets/runtime/workflow/lib/component-roles.mjs';
const comp=(ref,part,pins)=>({props:{Designator:ref,'Manufacturer Part':part,'Convert to PCB':'yes'},
  pinInfoMap:Object.fromEntries(pins.map(([number,name,net])=>[number,{number,name,net}]))});
test('renamed MOSFET and anonymous load net cannot disappear into signal default',()=>{
  const enet={version:'2.0.0',components:{a:comp('XA','GENERIC',[[1,'G','CTRL'],[2,'S','RETURN'],[3,'D','ANON']]),
    b:comp('PORT_B','TERMINAL BLOCK',[[1,'1','ANON'],[2,'2','SUPPLY']])}};
  const before=structuredClone(enet),result=currentPathInventory(enet,{groundNets:['RETURN']});
  assert.ok(result.unresolved.includes('ANON'));assert.ok(!result.paths.some(p=>p.net==='CTRL'));
  assert.equal(result.paths.find(p=>p.net==='RETURN').status,'RETURN_COPPER_REVIEW');
  assert.deepEqual(enet,before);
  const declared=currentPathInventory(enet,{groundNets:['RETURN'],powerNets:[{name:'ANON',widthMil:60}]});
  assert.equal(declared.paths.find(p=>p.net==='ANON').currentCapacity,'NOT_VERIFIED');
  assert.ok(!declared.unresolved.includes('ANON'));
});
test('driver, shunt and switching nodes use source pin functions without board-specific names',()=>{
  const enet={version:'2.0.0',components:{a:comp('DR','ANY DRIVER',[[1,'OA1','PHASE'],[2,'BRA','SHUNT'],[3,'PH','SWITCH']]),
    b:comp('JX','HEADER',[[1,'1','PHASE']])}};
  assert.deepEqual(new Set(currentPathInventory(enet).unresolved),new Set(['PHASE','SHUNT','SWITCH']));
  assert.throws(()=>currentPathInventory({}),/metadata/);
});
test('LX, FO/BO and paired speaker outputs remain reviewable through renamed native headers',()=>{
  const enet={version:'2.0.0',components:{
    a:comp('REG_Z','UNSPECIFIED',[[7,' lx ','ANON_SWITCH'],[8,'FB','FEEDBACK']]),
    b:comp('DRIVE_W','UNSPECIFIED',[[11,'FO','LOAD_A'],[12,'FO','LOAD_A'],[13,'BO','LOAD_B'],[14,'FI','CONTROL_A'],[15,'BI','CONTROL_B']]),
    c:{...comp('RENAMED_PORT','UNSPECIFIED',[[1,'1','LOAD_A'],[2,'2','LOAD_B']]),
      props:{Designator:'RENAMED_PORT','Convert to PCB':'yes',FootprintName:'HDR-TH_2P-P3.50-H-M'}},
    d:comp('AUDIO_BLOCK','UNSPECIFIED',[[41,'SPK+','AUDIO_P'],[42,'SPK-','AUDIO_N'],[43,'MIC+','INPUT_P'],[44,'MIC-','INPUT_N']]),
    e:{...comp('RENAMED_SOCKET','UNSPECIFIED',[[5,'1','AUDIO_P'],[6,'2','AUDIO_N']]),
      props:{Designator:'RENAMED_SOCKET','Convert to PCB':'yes',FootprintName:'CONN-TH_2P-P1.25'}},
    f:comp('INPUT_PORT','HEADER',[[1,'1','INPUT_P'],[2,'2','INPUT_N']])
  }};
  const frozen=structuredClone(enet),result=currentPathInventory(enet);
  assert.deepEqual(new Set(result.unresolved),new Set(['ANON_SWITCH','LOAD_A','LOAD_B','AUDIO_P','AUDIO_N']));
  assert.equal(result.paths.find(p=>p.net==='LOAD_A').sources.length,2);
  assert.deepEqual(result.paths.find(p=>p.net==='AUDIO_N').roles,['speaker-output']);
  assert.ok(result.paths.every(p=>p.currentCapacity==='NOT_VERIFIED'));
  assert.deepEqual(enet,frozen);
});
test('BJT collection requires a complete named transistor and actual load endpoint',()=>{
  const enet={version:'2.0.0',components:{
    a:comp('SWITCH_X','UNSPECIFIED',[[9,'C','ANONYMOUS_LOAD'],[7,'B','BIAS'],[8,'E','RETURN_X']]),
    b:{...comp('LOAD_X','UNSPECIFIED',[[1,'1','SUPPLY_X'],[2,'2','ANONYMOUS_LOAD']]),
      props:{Designator:'LOAD_X','Convert to PCB':'yes',FootprintName:'BUZ-TH_D9.0-P4.0',Description:'passive magnetic buzzer'}},
    c:comp('PARTIAL_X','UNSPECIFIED',[[1,'C','UNRELATED'],[2,'A','RETURN_X']]),
    d:comp('FALSE_X','UNSPECIFIED',[[1,'B','CTRL_X'],[2,'C','INTERNAL_X'],[3,'E','RETURN_X']]),
    e:comp('BIAS_PORT','HEADER',[[1,'1','BIAS'],[2,'2','INTERNAL_CONTROL']]),
    f:comp('TP_ONLY','TESTPOINT',[[1,'1','INTERNAL_X']])
  }};
  const result=currentPathInventory(enet,{groundNets:['RETURN_X']});
  assert.deepEqual(result.unresolved,['ANONYMOUS_LOAD']);
  assert.deepEqual(result.paths.map(p=>p.net),['ANONYMOUS_LOAD','RETURN_X']);
  assert.deepEqual(result.paths.find(p=>p.net==='RETURN_X').roles,['load-switch-emitter']);
  assert.equal(result.paths.find(p=>p.net==='RETURN_X').status,'RETURN_COPPER_REVIEW');
  assert.ok(!result.paths.some(p=>p.net==='BIAS'||p.net==='UNRELATED'||p.net==='INTERNAL_X'));
});
test('native header footprints identify connectivity without treating mounting holes as connectors',()=>{
  assert.equal(isConnectorComponent({ref:'RENAMED',footprint:'HDR-SMD_2P-P1.27-H-M'}),true);
  assert.equal(isConnectorComponent({ref:'RENAMED',footprint:'HDR-TH_3P-P2.00-V-M'}),true);
  assert.equal(isConnectorComponent({ref:'H4',footprint:'HOLE_D3.2'}),false);
  assert.equal(isConnectorComponent({ref:'RENAMED',footprint:'RES-SMD_L1.6-W0.8'}),false);
  assert.equal(isConnectorComponent({ref:'RENAMED',part:'HEADER',role:'testpoint'}),false);
});
