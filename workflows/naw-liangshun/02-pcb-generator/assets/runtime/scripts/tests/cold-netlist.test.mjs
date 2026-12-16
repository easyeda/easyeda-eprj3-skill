import test from 'node:test';import assert from 'node:assert/strict';
import {checkColdNetlists} from '../../workflow/lib/cold-netlist.mjs';
const net='[\nDESIGNATOR\nIO_A\nFOOTPRINT\nR\n]\n[\nDESIGNATOR\nIO_B\nFOOTPRINT\nR\n]\n(\nDATA\nIO_A-1 R\nIO_B-1 R\n)';
function fixture(){
 const component=(ref,pins)=>({props:{Designator:ref,DeviceName:'Header',Footprint:'f'},pinInfoMap:Object.fromEntries(pins.map(([number,net])=>[number,{number,net}]))});
 const jlcNetlist={version:'2.0.0',components:{a:component('IO_A',[['1','DATA'],['2','RESERVED']]),b:component('IO_B',[['1','DATA']])}};
 return {v:{netlist:net,pcbNetlist:net,jlcNetlist,pcb:{geometry:{pads:[{k:'IO_A:2',net:'RESERVED'}]}}},c:{components:[{ref:'IO_A'},{ref:'IO_B'}],expectGroups:[{name:'DATA',pins:['IO_A.1','IO_B.1']},{name:'RESERVED',pins:['IO_A.2']}],pcb:{}}};
}
test('冷开单端网只由新导出JLCEDA原理图与实际PCB盘共同补齐，逐pin全核对',()=>{
 const {v,c}=fixture(),r=checkColdNetlists(v,c);assert.equal(r.pins,3);assert.equal(r.nets,2);assert.equal(r.allPinsIdentical,true);assert.equal(r.singletonReadback.length,1);assert.equal(v.pcbNetlist,net);
});
test('单端网缺实盘、错网、重复物理盘冲突及缺SCH导出均不能从输入补造',()=>{
 for(const mutate of [v=>v.pcb.geometry.pads=[],v=>v.pcb.geometry.pads[0].net='DATA',v=>v.pcb.geometry.pads.push({k:'IO_A:2',net:'FOREIGN'}),v=>delete v.jlcNetlist]){const {v,c}=fixture();mutate(v);assert.throws(()=>checkColdNetlists(v,c));}
});
test('两份SCH导出矛盾或Protel2漏掉多端网时拒绝，不能当单端格式缺项放行',()=>{
 const a=fixture();a.v.jlcNetlist.components.a.pinInfoMap['1'].net='OTHER';assert.throws(()=>checkColdNetlists(a.v,a.c),/矛盾/);
 const b=fixture();b.v.jlcNetlist.components.b.pinInfoMap['2']={number:'2',net:'RESERVED'};assert.throws(()=>checkColdNetlists(b.v,b.c),/遗漏多端/);
});
