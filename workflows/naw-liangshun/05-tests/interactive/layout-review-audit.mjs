/** Read-only audit of the actual layout-review delivery, not a routing acceptance. */
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import crypto from 'node:crypto';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {readExternalNetlist} from '../../02-pcb-generator/scripts/from-project.mjs';
import {verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {taskDirs,readOperations,unresolvedWrites} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {layoutFingerprint,reviewFilesCurrent} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {nativeMatchesBoard} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
const id='interactive-phase6-layout-review-20261028a',d=taskDirs(id),e='runtime/evidence/interactive-phase6-review-20261028a',read=f=>JSON.parse(fs.readFileSync(f,'utf8')),sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const state=read(d.stateFile),ops=readOperations(id),r=state.workflow.currentReview,document=read(r.coordinatesPath),native=nativePcbGeometry(path.join(r.dir,'pcb/PCB1.epcb2'));
const rows=[],check=(name,ok,detail)=>{rows.push({name,ok,detail});assert.equal(ok,true,name+': '+JSON.stringify(detail));};
check('waiting for user, no routing approval or final receipt',state.workflow.stage==='AWAITING_LAYOUT_REVIEW'&&state.workflow.routingApproval===null&&!fs.existsSync(d.receiptFile),state.workflow.stage);
check('actual native snapshot has six components and twelve pads, no copper',native.ok&&native.docs.filter(x=>x.docType==='PCB').flatMap(x=>x.recs).filter(x=>x.type==='COMPONENT').length===6&&native.pads.length===12&&native.lines.length===0&&native.vias.length===0&&native.pours.length===0&&native.solidFills.length===0,{pads:native.pads.length,lines:native.lines.length});
check('actual four copper layers',JSON.stringify(native.copperLayers)==='[1,2,15,16]',native.copperLayers);
check('review artifact hashes and cold layout fingerprint are current',reviewFilesCurrent(r)&&document.coldOpenConsistent&&layoutFingerprint(document.board)===r.layoutFingerprint,r.reviewId);
const taskFile=path.resolve('tasks/agent',id+'.json'),task=read(taskFile),constraints=read(path.resolve(path.dirname(taskFile),task.constraints)),circuit=read(path.join(d.evidenceDir,'source-contract.json'));circuit.pcb={...constraints.pcb,layoutOnly:true};
const geometry=verifyLayout(native,circuit);check('native full-envelope layout rechecks independently',geometry.ok,geometry);
const original=readExternalNetlist(path.resolve(path.dirname(taskFile),task.netlist));
for(const net of original.nets){const actual=[...new Set(native.pads.filter(p=>p.net===net.name).map(p=>p.k))].sort(),expected=[...new Set(net.pins.map(x=>x.replace(/[:.](?=[^:.]+$)/,':')))].sort();check('independent netlist '+net.name,JSON.stringify(actual)===JSON.stringify(expected),{actual,expected});}
const components=native.docs.find(x=>x.docType==='PCB').recs.filter(x=>x.type==='COMPONENT'),byRef=new Map(components.map(x=>[x.body.attrs.Designator,x.body]));
for(const c of document.board.components){const p=byRef.get(c.ref);check('actual position/rotation '+c.ref,!!p&&Math.hypot(p.x-c.x,p.y-c.y)<.0002&&p.angle===c.rotationDeg&&p.layerId===c.layerId,{x:p?.x,y:p?.y,angle:p?.angle});}
check('R2 mechanical anchor retained',byRef.get('R2').x===283.45&&byRef.get('R2').y===-174.63&&byRef.get('R2').angle===0,byRef.get('R2').x);
check('only seven component mutations, no routing dispatch',ops.filter(x=>x.kind==='geometry-dispatch').length===7&&ops.filter(x=>x.kind==='geometry-dispatch').every(x=>['move_component','place_component'].includes(x.action)),ops.filter(x=>x.kind==='geometry-dispatch').map(x=>x.action));
const reviews=ops.filter(x=>x.kind==='layout-review');check('two distinct review versions remain',reviews.length===2&&reviews[0].reviewId!==reviews[1].reviewId&&reviews.every(x=>fs.existsSync(x.projectPath)),reviews.map(x=>x.reviewId));
const first=read(path.join(path.dirname(reviews[0].projectPath),'layout-review.json'));check('C1 adjustment created a new actual layout',first.board.components.find(c=>c.ref==='C1').y===-340&&document.board.components.find(c=>c.ref==='C1').y===-307.5&&first.layoutFingerprint!==r.layoutFingerprint,{from:-340,to:-307.5});
const v1=nativePcbGeometry(path.join(path.dirname(reviews[0].projectPath),'pcb/PCB1.epcb2')),active=nativePcbGeometry(path.join(state.bindings.targetDir,'pcb/PCB1.epcb2'));
check('review project document IDs are isolated',new Set([native.docs.find(x=>x.docType==='PCB').meta.uuid,v1.docs.find(x=>x.docType==='PCB').meta.uuid,active.docs.find(x=>x.docType==='PCB').meta.uuid]).size===3,r.projectPath);
const failure=ops.find(x=>x.kind==='project-version'&&x.version.kind==='failure')?.version;check('layout failure project preserved with hashes',!!failure&&failure.files.every(x=>sha(x.path)===x.sha256),failure?.projectPath);
const failedNative=nativePcbGeometry(path.join(failure.dir,'pcb/PCB1.epcb2'));check('preserved failure still reproduces native layout conflict',!verifyLayout(failedNative,circuit).ok,failure.versionId);
for(const f of read(e+'/protected-failure.json'))check('previous failure preserved '+path.basename(f.path),sha(f.path)===f.sha256,f.sha256);
for(const f of read(e+'/baseline-manifest.json').filter(x=>['pcb-task.mjs','02-pcb-generator/WORKFLOW.md'].includes(x.path)))check('legacy protected '+f.path,sha(f.path)===f.sha256,f.sha256);
check('no pending writes and native layout saved',unresolvedWrites(ops).length===0&&read(e+'/native-layout-saved.json').nativeProjectSaved,state.revision);
const deniedRoute=ops.find(x=>x.kind==='reject'&&x.action==='create_segment'&&x.code==='CONSTRAINT_VIOLATION');
check('unapproved route was rejected before dispatch',!!deniedRoute&&!ops.some(x=>x.kind==='dispatch'&&x.operationId===deniedRoute.operationId),deniedRoute?.operationId);
const budget=read(e+'/run-budget.json');check('all geometry within declared budget',ops.filter(x=>x.kind==='geometry-dispatch').every(x=>Date.parse(x.at)<Date.parse(budget.budget.deadline))&&7<=budget.budget.maxGeometryActions,budget.budget);
const root=path.resolve(path.dirname(taskFile),task.source),h=crypto.createHash('sha256');function walk(dir){for(const x of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const f=path.join(dir,x.name);if(x.isDirectory())walk(f);else{h.update(path.relative(root,f).replaceAll('\\','/')+':');h.update(fs.readFileSync(f));h.update('\n');}}}walk(root);check('source project unchanged',h.digest('hex')===state.bindings.sourceHash,state.bindings.sourceHash);
check('native working project matches the saved layout',nativeMatchesBoard(active,document.board)&&verifyLayout(active,circuit).ok,state.bindings.projectPath);
const report={ok:true,isPcbVerified:false,stage:'AWAITING_LAYOUT_REVIEW',at:new Date().toISOString(),taskId:id,reviewId:r.reviewId,checks:rows.length,rows,projectPath:r.projectPath,previewPath:r.previewPath};
const at=process.argv.indexOf('--output');if(at>=0)fs.writeFileSync(process.argv[at+1],JSON.stringify(report,null,2),{flag:'wx'});console.log(JSON.stringify({...report,rows:undefined},null,2));
