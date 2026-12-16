import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {projectFileManifest,currentProjectFiles} from '../../02-pcb-generator/assets/runtime/interactive/project-manifest.mjs';

test('native manifests bind the complete relative file set and byte content',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-native-manifest-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=path.join(directory,'board.eprj3');fs.writeFileSync(project,'synthetic project');
  fs.mkdirSync(path.join(directory,'pcb'));const pcb=path.join(directory,'pcb','PCB1.epcb2');fs.writeFileSync(pcb,'synthetic pcb');
  const manifest=projectFileManifest(project);
  assert.deepEqual(manifest.map(file=>file.path),['board.eprj3','pcb/PCB1.epcb2']);
  assert.deepEqual(currentProjectFiles(project,manifest),manifest);
  fs.writeFileSync(path.join(directory,'diagnostic.json'),'not a native file');assert.deepEqual(currentProjectFiles(project,manifest),manifest);
  const extra=path.join(directory,'extra.esch2');fs.writeFileSync(extra,'unexpected document');
  assert.throws(()=>currentProjectFiles(project,manifest),/file set/);fs.unlinkSync(extra);
  fs.unlinkSync(pcb);assert.throws(()=>currentProjectFiles(project,manifest),/file set/);fs.writeFileSync(pcb,'synthetic pcb');
  fs.writeFileSync(pcb,'synthetic PCB');assert.throws(()=>currentProjectFiles(project,manifest),/bytes/);
});

test('native manifests reject traversal, duplicate entries and missing binding fields',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-native-manifest-invalid-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=path.join(directory,'board.eprj3');fs.writeFileSync(project,'synthetic');const [entry]=projectFileManifest(project);
  for(const manifest of [[{...entry,path:'../board.eprj3'}],[{...entry,path:path.resolve(project)}],[entry,entry],
    [{...entry,path:'folder/../board.eprj3'}],[{...entry,bytes:undefined}],[{...entry,sha256:'label-only'}],[{...entry,path:'other.eprj3'}]]){
    assert.throws(()=>currentProjectFiles(project,manifest));
  }
});

test('native manifests include schematic variants and every source-isolated document format',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-native-manifest-variants-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const project=path.join(directory,'board.eprj3');fs.writeFileSync(project,'synthetic project');
  fs.mkdirSync(path.join(directory,'sch'));
  for(const extension of ['esch2','ecfg','epcb2','epan2','evar'])fs.writeFileSync(path.join(directory,'sch','document.'+extension),'synthetic '+extension);
  const manifest=projectFileManifest(project);
  assert.equal(manifest.length,6);assert.deepEqual(currentProjectFiles(project,manifest),manifest);
  const variant=path.join(directory,'sch','document.evar');
  fs.writeFileSync(variant,'synthetic EVAR');assert.throws(()=>currentProjectFiles(project,manifest),/bytes/);
  fs.writeFileSync(variant,'synthetic evar');fs.unlinkSync(variant);assert.throws(()=>currentProjectFiles(project,manifest),/file set/);
  fs.writeFileSync(variant,'synthetic evar');fs.writeFileSync(path.join(directory,'sch','added.EVAR'),'synthetic evar');
  assert.throws(()=>currentProjectFiles(project,manifest),/file set/);
});
