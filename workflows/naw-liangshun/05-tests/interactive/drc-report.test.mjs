import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeDrcReport} from '../../02-pcb-generator/assets/runtime/interactive/drc-report.mjs';
import {normalizeDrcReport as journalDrc} from '../../02-pcb-generator/assets/runtime/interactive/journal.mjs';

test('live checks and cold completion use the same native DRC normalizer',()=>{
 assert.equal(journalDrc,normalizeDrcReport);
 const rows=[{name:'Connection Error',count:2,list:[{name:'RETURN',list:[
  {net:'RETURN',errorType:'Connection Error'},{net:'RETURN',errorType:'Connection Error'}]}]},
 {name:'Clearance Error',count:3}];
 const before=structuredClone(rows),report=normalizeDrcReport({items:rows});
 assert.equal(report.checked,true);assert.equal(report.status,'HAS_ISSUES');assert.equal(report.total,5);
 assert.deepEqual(report.byType,{'Connection Error':2,'Clearance Error':3});
 assert.deepEqual(report.unconnectedObjectsByNet,{RETURN:2});assert.deepEqual(rows,before);
 assert.deepEqual(normalizeDrcReport({errors:rows}),report);
});

test('only actual empty native DRC lists are clean',()=>{
 for(const input of [[],{items:[]},{errors:[]}]){
  const report=normalizeDrcReport(input);assert.equal(report.checked,true);assert.equal(report.total,0);assert.equal(report.status,'CLEAN');
 }
 for(const input of [undefined,null,{},'[]',false,0])assert.equal(normalizeDrcReport(input).checked,false);
 assert.equal(normalizeDrcReport([],'native failure').checked,false);
 assert.equal(normalizeDrcReport([],null,'details unavailable').checked,false);
});

test('native entries without a valid positive count still remain issues',()=>{
 for(const count of [undefined,0,-1,'invalid',Infinity]){
  const report=normalizeDrcReport([{name:'Connection Error',count}]);assert.equal(report.total,1);assert.equal(report.status,'HAS_ISSUES');
 }
 assert.equal(normalizeDrcReport([{name:'Spacing Error',count:2},{name:'Spacing Error',count:4}]).total,6);
 assert.equal(normalizeDrcReport(Array.from({length:25},()=>({type:'Connection Error'}))).sample.length,20);
});
