import test from 'node:test';import assert from 'node:assert/strict';import {clipRegionLine,planRegionCut} from '../pcb-region-repair.mjs';
test('区域裁剪保持直线外部片段和精确边界端口，切线不误拆',()=>{
 const box={minX:40,maxX:60,minY:40,maxY:60},l={net:'N',layer:1,w:8,x1:0,y1:50,x2:100,y2:50};assert.deepEqual(clipRegionLine(l,box),[.4,.6]);
 assert.equal(clipRegionLine({...l,y1:0,y2:0},box),null);
 const args={pads:[],nets:[{name:'N',pins:[]}],bounds:{minX:0,maxX:100,minY:0,maxY:100},groundNet:'G'},route={lines:[l],vias:[]};
 const cut=planRegionCut(args,route,{nets:['N'],center:[50,50],radius:10,focus:'N'});
 assert.deepEqual(cut.lines.map(l=>[l.x1,l.x2]),[[0,40],[60,100]]);assert.deepEqual(cut.ports.map(p=>[p.x,p.y]),[[40,50],[60,50]]);assert.equal(cut.removedLines.length,1);
});
test('非阻挡过孔留作真实跨层锚点，不能把区域内所有孔一起删除',()=>{
 const args={pads:[],nets:[{name:'N',pins:[]},{name:'B',pins:[]}],netWidths:{N:8,B:8},bounds:{minX:0,maxX:300,minY:0,maxY:300},groundNet:'G'},vias=[{net:'B',x:102,y:100,diameter:24.02,holeDiameter:12.01},{net:'B',x:170,y:100,diameter:24.02,holeDiameter:12.01}];
 const cut=planRegionCut(args,{lines:[],vias},{nets:['N','B'],center:[100,100],radius:90,focus:'N'});
 assert.deepEqual(cut.removedVias,[vias[0]]);assert.deepEqual(cut.vias,[vias[1]]);assert.ok(cut.ports.some(p=>p.x===170&&p.through));
 assert.throws(()=>planRegionCut({...args,protectedNets:['B']},{lines:[],vias},{nets:['N','B'],center:[100,100],radius:90,focus:'N'}),/Protected/);
});
