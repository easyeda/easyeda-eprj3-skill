import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

async function execute(file, eda, args = {}) {
  const code = fs.readFileSync(new URL('../../workflow/code/' + file, import.meta.url), 'utf8');
  const run = vm.runInNewContext('(async function(){\n' + code + '\n})', {
    eda, __CLI__: { args }, setTimeout: fn => { fn(); return 0; }, console,
  });
  return run();
}
test('无PCB文档时创建并关联既有原理图，读回确认后才成功', async () => {
  let created = false, requestedBoard, focused = false;
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p', data: [{ schematic: { uuid: 'sch', page: [{ uuid: 'page' }] }, pcb: created ? { uuid: 'pcb' } : null }] }) },
    dmt_EditorControl: { openDocument: async () => { focused = true; } },
    dmt_Pcb: { createPcb: async name => { assert(focused, 'create requires actual schematic focus'); requestedBoard = name; created = true; return 'pcb'; } } };
  const r = await execute('from-project-prepare.js', eda, { schematicUuid: 'sch', boardName: 'Board1' });
  assert.equal(r.ok, true); assert.equal(r.created, true); assert.equal(requestedBoard, 'Board1');
});
test('原理图UUID不匹配时不能借旧工程焦点创建PCB', async () => {
  let mutations = 0;
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'old', data: [{ schematic: { uuid: 'old-sch' } }] }) },
    dmt_Pcb: { createPcb: async () => { mutations++; } } };
  const r = await execute('from-project-prepare.js', eda, { schematicUuid: 'expected' });
  assert.equal(r.ok, false); assert.equal(mutations, 0);
});
test('已有PCB文档时复用，不能重复创建', async () => {
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p', data: [{ schematic: { uuid: 'sch' }, pcb: { uuid: 'pcb' } }] }) },
    dmt_Pcb: { createPcb: async () => { throw new Error('must not create'); } } };
  assert.equal((await execute('from-project-prepare.js', eda, { schematicUuid: 'sch' })).created, false);
});
test('导入原理图路径调用force=true，沿用源器件；不重新搜索库', async () => {
  let imported = false, importArgs, importedReads = 0;
  let cx = 17, cy = 17;
  const comp = () => { const x=cx, y=cy; return { getState_PrimitiveId: () => 'c', getState_Designator: () => 'R1', getState_X: () => x,
    getState_Y: () => y, getState_Rotation: () => 0 }; };
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p', data: [{ schematic: { uuid: 'sch', page: [{ uuid: 'page' }] }, pcb: { uuid: 'pcb' } }] }) },
    dmt_EditorControl: { openDocument: async () => 'tab' },
    sch_ManufactureData: { getNetlistFile: async (_, kind) => ({ text: async () => kind === 'JLCEDA' ? JSON.stringify({components:{uid:{props:{Designator:'R1'},pinInfoMap:{1:{number:'1',net:'A'},2:{number:'2',net:'RESERVED'}}}}}) : '(\nA\nR1-1 R0603 Passive\n)\n' }) },
    pcb_Layer: { getTheNumberOfCopperLayers: async () => 2 },
    pcb_PrimitiveComponent: { getAll: async () => imported && ++importedReads >= 3 ? [comp()] : [], modify: async (_, v) => { cx=v.x ?? cx; cy=v.y ?? cy; return true; },
      getAllPinsByPrimitiveId: async () => [{ x: cx, y: cy, rotation: 0, pad: ['RECT', 10, 10] }] },
    pcb_PrimitivePolyline: { getAll: async () => [{ getState_Layer: () => 11,
      getState_Polygon: () => ({ getSource: () => [0, 0, 'L', 500, 0, 500, 500, 0, 500, 0, 0] }) }] },
    pcb_Document: { importChanges: async (...args) => { importArgs = args; imported = true; return true; }, save: async () => true },
    pcb_Drc: { check: async () => [] }, pcb_PrimitiveLine: { getAll: async () => [] }, pcb_PrimitiveVia: { getAll: async () => [] },
    lib_Device: { search: async () => { throw new Error('must not re-search source devices'); } } };
  const r = await execute('05-pcb.js', eda, { buildOnly: true, circuit: {
    components: [{ ref: 'R1' }], nets: [{ name: 'A', pins: ['R1.1'] },{name:'RESERVED',pins:['R1.2']}], _provenance: { source: 'existing-schematic-netlist' },
    pcb: { layers: 2, layoutEngine: 'ours', positions: { R1: [100, 100] }, connectors: [{ ref: 'R1', edge: 'left', rotation: 90 }],
      outline: [0, 0, 'L', 500, 0, 500, 500, 0, 500, 0, 0] } } });
  assert.equal(r.ok, true, r.error); assert.deepEqual(importArgs, ['sch', true]); assert.equal(r.nativeImport.components, 1);
  assert.equal(r.importReadback.length, 3); // return true can precede actual component creation
  assert.equal(r.netlistEvidence.actualPins,2);assert.equal(r.pinNet['R1.2'],'RESERVED');assert.equal(r.netlistEvidence.missingContractPins.length,0);
  assert.equal(cx, 25); assert.equal(cy, 250); // pad half-width 5 + inset 20, independent of stale component snapshots
});
test('DRC布尔返回true但缺详细检查结果时不得通过', async () => {
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => ({ data: [{ pcb: { uuid: 'pcb' } }] }) },
    dmt_EditorControl: { openDocument: async () => 'tab' }, pcb_Document: { save: async () => true }, pcb_Drc: { check: async () => true } };
  const r = await execute('pcb-final-drc.js', eda);
  assert.equal(r.ok, false); assert.equal(r.count, null);
});
test('差分规则创建并读回；假成功且未落入规则表时失败', async () => {
  let pairs = [];
  const drc = { getAllDifferentialPairs: async () => pairs, createDifferentialPair: async (name, positiveNet, negativeNet) => {
    pairs.push({ name, positiveNet, negativeNet }); return true;
  } };
  const args = { differentialPairs: [{ name: 'USB', positive: 'DP', negative: 'DM' }] };
  const eda = { pcb_Drc: drc, pcb_Document: { save: async () => true } };
  assert.equal((await execute('pcb-project-rules.js', eda, args)).ok, true);
  pairs = []; drc.createDifferentialPair = async () => true;
  assert.equal((await execute('pcb-project-rules.js', eda, args)).ok, false);
});
test('等长规则名冲突不覆盖原规则；跨网络路径只记录路径验收', async () => {
  const eda = { pcb_Document: { save: async () => true }, pcb_Drc: {
    getAllDifferentialPairs: async () => [], getAllEqualLengthNetGroups: async () => [{ name: 'BUS', nets: ['OLD'] }],
    createEqualLengthNetGroup: async () => { throw new Error('must not overwrite'); } } };
  const path = { segments: [{ net: 'A' }] };
  assert.equal((await execute('pcb-project-rules.js', eda, { equalLengthGroups: [{ name: 'BUS', paths: [path] }] })).ok, false);
  const multi = await execute('pcb-project-rules.js', eda, { equalLengthGroups: [{ name: 'TOTAL', paths: [{ segments: [{ net: 'A' }, { net: 'B' }] }] }] });
  assert.equal(multi.ok, true); assert.equal(multi.equalLengthGroups[0].status, 'PATH_CHECK_ONLY');
});
test('必需规则收尾不创建地线或删旧填充；窄电源线须重布，不能事后强行加粗', async () => {
  const changes=[];
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveLine:{getAll:async()=>[{getState_Net:()=> 'SUPPLY',getState_LineWidth:()=>5,getState_PrimitiveId:()=> 'L'}],
      modify:async(id,options)=>{changes.push([id,options.lineWidth]);return true;},create:()=>{throw new Error('禁止创建地线');}},
    pcb_PrimitiveVia:{create:()=>{throw new Error('禁止自动打孔');}},pcb_PrimitiveFill:{delete:()=>{throw new Error('禁止删除已有填充');}},
    pcb_PrimitivePour:{getAll:async()=>[]},pcb_Document:{save:async()=>true}};
  const r=await execute('pcb-gnd-fanout.js',eda,{stitches:[],contract:{ok:true,ground:{mode:'pour-only',nets:['RET']},powerNets:[{name:'SUPPLY',widthMil:30}]}});
  assert.equal(r.ok,false);assert.equal(r.powerWidth.failed.length,1);assert.deepEqual(changes,[]);assert.equal(r.fanout.attempted,false);
  eda.pcb_PrimitiveLine.getAll=async()=>[{getState_Net:()=> 'SUPPLY',getState_LineWidth:()=>30,getState_PrimitiveId:()=> 'L'}];
  assert.equal((await execute('pcb-gnd-fanout.js',eda,{stitches:[],contract:{ok:true,ground:{mode:'pour-only',nets:['RET']},powerNets:[{name:'SUPPLY',widthMil:30}]}})).ok,true);
  assert.equal((await execute('pcb-gnd-fanout.js',eda)).ok,false);
});
test('写盘边界先验证整份线宽/孔径请求，无效请求不删除已有铜；有效过孔沿用规划尺寸',async()=>{
  const mutations=[],route={lines:[{net:'SUPPLY',layer:1,x1:10,y1:10,x2:100,y2:10,w:5}],
    vias:[{net:'SUPPLY',x:100,y:10,diameter:24.02,holeDiameter:12.01}],report:{failed:[]}};
  const eda={sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>JSON.stringify(route)})},
    dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveLine:{getAll:async()=>[{getState_PrimitiveId:()=> 'old'}],delete:async()=>mutations.push('delete'),create:async(...args)=>{mutations.push(['line',...args]);return {};}},
    pcb_PrimitiveVia:{getAll:async()=>[],create:async(...args)=>{mutations.push(['via',...args]);return {};}},pcb_Document:{save:async()=>true}};
  const args={routeFile:'route.json',contract:{ok:true,ground:{mode:'pour-only',nets:['RETURN']},routeWidths:{SUPPLY:20}}};
  assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,false);assert.deepEqual(mutations,[]);
  route.lines[0].w=20;assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,true);
  assert.deepEqual(mutations.find(x=>Array.isArray(x)&&x[0]==='via'),['via','SUPPLY',100,10,12.01,24.02,0]);
  mutations.length=0;delete route.vias[0].diameter;assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,false);assert.deepEqual(mutations,[]);
});

test('写盘仅接纳绑定实际焊盘的限定收颈，范围与累计预算越界均在删除前拒绝',async()=>{
  const mutations=[],route={lines:[{net:'SUPPLY',layer:1,x1:100,y1:100,x2:160,y2:100,w:8}],vias:[],report:{failed:[]}};
  const eda={sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>JSON.stringify(route)})},
    dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveLine:{getAll:async()=>[{getState_PrimitiveId:()=> 'old'}],delete:async()=>mutations.push('delete'),create:async()=>{mutations.push('line');return {};}},
    pcb_PrimitiveVia:{getAll:async()=>[]},pcb_Document:{save:async()=>true}};
  const e={pad:'U9.2',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,reason:'封装出口'};
  const args={routeFile:'r.json',neckPads:[{k:'U9:2',ref:'U9',num:'2',net:'SUPPLY',layer:1,x:100,y:100}],
    contract:{ok:true,ground:{mode:'pour-only',nets:['RETURN']},routeWidths:{SUPPLY:20},powerNets:[{name:'SUPPLY',widthMil:20,neckExceptions:[e]}]}};
  assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,true);assert.deepEqual(mutations,['delete','line']);
  for(const change of [r=>{r.lines[0].x2=181;},r=>r.lines.push({...r.lines[0]}),r=>{r.lines[0].w=7;},r=>{r.lines[0].layer=2;}]){
    const before=structuredClone(route);mutations.length=0;change(route);
    assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,false);assert.deepEqual(mutations,[]);Object.assign(route,before);
  }
  mutations.length=0;args.neckPads=[];assert.equal((await execute('pcb-apply-route.js',eda,args)).ok,false);assert.deepEqual(mutations,[]);
});
