import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const sourcePath='02-pcb-generator/assets/runtime/interactive/code/agent-source-layout.js';
const text=fs.readFileSync(sourcePath,'utf8');

test('source-first PCB layout script is an injected async module with guarded sources',()=>{
  assert.match(text,/getDocumentSource/);
  assert.match(text,/setDocumentSource/);
  assert.match(text,/source coordinates differ from guarded before state/);
  assert.match(text,/terminated/);
  assert.match(text,/pcb_Document\.save/);
  assert.doesNotMatch(text,/writeFileSync|fs\./);
  assert.match(text,/never edits \.epcb2 on disk directly/);
});

test('source record parser preserves the trailing record terminator',()=>{
  const line=JSON.stringify({type:'COMPONENT',id:'c1'})+'||'+JSON.stringify({x:1,y:2})+'|';
  const split=line.indexOf('||'),raw=line.slice(split+2),terminated=/\|\s*$/.test(raw),payload=terminated?raw.replace(/\|\s*$/,''):raw;
  assert.equal(JSON.parse(payload).x,1);
  assert.equal(terminated,true);
});

test('source move contract names one component and guarded before coordinates',()=>{
  assert.match(text,/A\.target\?\.ref/);
  assert.match(text,/Number\.isFinite\(A\.parameters\?\.x\)/);
  assert.match(text,/parentId === c\.id/);
  assert.match(text,/a\.body\.parentId !== target\.id/);
});

test('source layout refuses duplicate designators and verifies an optional component id',()=>{
  assert.match(text,/component designator is not unique in source/);
  assert.match(text,/matches\.length !== 1/);
  assert.match(text,/source component id differs from guarded target/);
  assert.doesNotMatch(text,/if \(ref === A\.target\.ref\) \{ target =/);
});

