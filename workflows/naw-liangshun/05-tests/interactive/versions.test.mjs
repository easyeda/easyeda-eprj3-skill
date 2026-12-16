import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {preserveProjectVersion,projectFiles,refreshProjectVersionManifest} from '../../02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {taskDirs} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
test('review/failure versions use independent document identities and never overwrite previous projects',()=>{
 const id='test-version-'+process.pid,base=path.resolve('runtime/version-tests',id),work=path.join(base,'work'),d=taskDirs(id);
 try{fs.mkdirSync(base,{recursive:true});fs.cpSync('05-tests/fixtures/eprj3/schematic-only-filter',work,{recursive:true});fs.writeFileSync(path.join(work,'version-manifest.json'),JSON.stringify({kind:'old-source-version'}));const index=fs.readdirSync(work).find(x=>x.endsWith('.eprj3')),state={bindings:{projectPath:path.join(work,index)}};
 writeSession(id,{sessionId:'unit-only',closedAt:null});assert.throws(()=>preserveProjectVersion(id,state),e=>e.code==='RECOVERY_REQUIRED');
 writeSession(id,{sessionId:'unit-only',closedAt:new Date().toISOString()});const before=projectFiles(work),a=preserveProjectVersion(id,state,{kind:'layout'}),b=preserveProjectVersion(id,state,{kind:'failure'});
 assert.notEqual(a.dir,b.dir);assert.deepEqual(projectFiles(work),before);assert.ok(fs.existsSync(a.projectPath));assert.ok(fs.existsSync(b.projectPath));
 assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir,'version-manifest.json'))).kind,'layout');assert.ok(fs.readdirSync(a.dir).some(n=>n.startsWith('inherited-version-')));assert.equal(JSON.parse(fs.readFileSync(path.join(work,'version-manifest.json'))).kind,'old-source-version');
 const source=JSON.parse(fs.readFileSync(state.bindings.projectPath)),snap=JSON.parse(fs.readFileSync(a.projectPath));assert.notDeepEqual(Object.keys(source.profile.schematics),Object.keys(snap.profile.schematics));
 }finally{assert.ok(base.startsWith(path.resolve('runtime/version-tests')+path.sep));assert.ok(d.base.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(base,{recursive:true,force:true});fs.rmSync(d.base,{recursive:true,force:true});}
});

test('refreshes a review manifest after writing mutable review evidence',()=>{
 const id='test-review-manifest-'+process.pid,base=path.resolve('runtime/version-tests',id),work=path.join(base,'work'),d=taskDirs(id);
 try{
  fs.mkdirSync(base,{recursive:true});fs.cpSync('05-tests/fixtures/eprj3/schematic-only-filter',work,{recursive:true});
  const index=fs.readdirSync(work).find(x=>x.endsWith('.eprj3')),state={bindings:{projectPath:path.join(work,index)}};
  writeSession(id,{sessionId:'unit-only',closedAt:new Date().toISOString()});
  const version=preserveProjectVersion(id,state,{kind:'layout'});
  const reviewFile=path.join(version.dir,'layout-review.json');fs.writeFileSync(reviewFile,JSON.stringify({schema:'test-review',ok:true}));
  refreshProjectVersionManifest(version);
  const manifest=JSON.parse(fs.readFileSync(path.join(version.dir,'version-manifest.json'),'utf8'));
  assert.equal(manifest.files.some(f=>path.resolve(f.path)===path.resolve(path.join(version.dir,'version-manifest.json'))),false);
  const listed=new Map(manifest.files.map(f=>[path.resolve(f.path),f.sha256]));
  for(const file of projectFiles(version.dir)){
   if(path.basename(file.path)==='version-manifest.json')continue;
   assert.equal(listed.get(path.resolve(file.path)),sha256(fs.readFileSync(file.path)),file.path);
  }
  assert.equal(listed.get(path.resolve(reviewFile)),sha256(fs.readFileSync(reviewFile)));
 }finally{assert.ok(base.startsWith(path.resolve('runtime/version-tests')+path.sep));assert.ok(d.base.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(base,{recursive:true,force:true});fs.rmSync(d.base,{recursive:true,force:true});}
});

test('continued task versions show today while internal identity, source and older versions remain intact',()=>{
 const id='test-date-'+process.pid+'-20261113a',base=path.resolve('runtime/version-tests',id),work=path.join(base,'work'),d=taskDirs(id);
 try{
  fs.mkdirSync(base,{recursive:true});fs.cpSync('05-tests/fixtures/eprj3/schematic-only-filter',work,{recursive:true});
  const index=fs.readdirSync(work).find(x=>x.endsWith('.eprj3')),state={taskId:id,revision:27,bindings:{projectPath:path.join(work,index)}};
  writeSession(id,{sessionId:'unit-date-only',closedAt:'2026-11-16T02:00:00.000Z'});
  const before=JSON.stringify(state),sourceFiles=projectFiles(work),dayOne=new Date(2026,10,16,10,0,0);
  const a=preserveProjectVersion(id,state,{kind:'partial',now:dayOne}),savedA=projectFiles(a.dir);
  const b=preserveProjectVersion(id,state,{kind:'partial',now:new Date(2026,10,17,8,0,0)});
  assert.ok(path.basename(a.projectPath).startsWith('test-date-'+process.pid+'-20261116a-partial-20261116-'));
  assert.ok(path.basename(b.projectPath).startsWith('test-date-'+process.pid+'-20261117a-partial-20261117-'));
  assert.equal(a.activeDate,'20261116');assert.equal(a.createdAt,dayOne.toISOString());assert.equal(a.taskId,id);
  assert.equal(a.sourceProjectPath,state.bindings.projectPath);assert.equal(path.basename(path.dirname(a.dir)),id);
  assert.equal(JSON.stringify(state),before);assert.deepEqual(projectFiles(work),sourceFiles);assert.deepEqual(projectFiles(a.dir),savedA);
  const manifest=JSON.parse(fs.readFileSync(path.join(a.dir,'version-manifest.json')));
  assert.equal(manifest.taskId,id);assert.equal(manifest.activeDate,'20261116');assert.equal(manifest.createdAt,dayOne.toISOString());
  assert.equal(manifest.sourceProjectPath,state.bindings.projectPath);assert.equal(manifest.projectName,path.basename(a.projectPath,'.eprj3'));
  const snap=JSON.parse(fs.readFileSync(a.projectPath));assert.equal(snap.name,a.projectName);
 }finally{assert.ok(base.startsWith(path.resolve('runtime/version-tests')+path.sep));assert.ok(d.base.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(base,{recursive:true,force:true});fs.rmSync(d.base,{recursive:true,force:true});}
});
