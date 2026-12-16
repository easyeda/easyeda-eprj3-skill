/** Independent disk, netlist and journal audit of the real F407 layout delivery. */
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import assert from 'node:assert/strict';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {readExternalNetlist} from '../../02-pcb-generator/scripts/from-project.mjs';
import {taskDirs,readOperations,unresolvedWrites} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {layoutFingerprint,reviewFilesCurrent,routingPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {nativeFile,nativeMatchesBoard} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import {verifyLayout,predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {projectCircuit} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {savedPlacementPrecisionProof} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
const id='interactive-stm32f407-layout-20261028c',d=taskDirs(id),e='runtime/evidence/'+id;
const read=f=>JSON.parse(fs.readFileSync(f,'utf8')),sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const state=read(d.stateFile),ops=readOperations(id),r=state.workflow.currentReview;
assert.ok(r,'No delivered layout review; this audit must not be used on an unfinished layout');
const document=read(r.coordinatesPath),native=nativePcbGeometry(nativeFile(id)),initial=read(e+'/initial-board.json');
const task=read('tasks/agent/'+id+'.json'),C=read(path.resolve('tasks/agent',task.constraints)),circuit=projectCircuit(id,C,{layoutOnly:true});
const rows=[],check=(name,ok,detail)=>{rows.push({name,ok,detail});assert.equal(ok,true,name+': '+JSON.stringify(detail));};
check('saved native layout awaiting user confirmation',state.workflow.stage==='AWAITING_LAYOUT_REVIEW'&&state.workflow.routingApproval===null&&!routingPermission(state,document.board).allowed,state.workflow.stage);
check('actual native 82 components 504 pads and four layers',native.ok&&native.docs.find(x=>x.docType==='PCB').recs.filter(x=>x.type==='COMPONENT').length===82&&native.pads.length===504&&JSON.stringify(native.copperLayers)==='[1,2,15,16]',{pads:native.pads.length,layers:native.copperLayers});
check('no copper routing has been written',native.lines.length===0&&native.vias.length===0&&native.pours.length===0&&native.solidFills.length===0,{lines:native.lines.length,vias:native.vias.length});
check('native independent geometry and project constraints pass',verifyLayout(native,circuit).ok&&verifyProjectConstraints(native,circuit).ok,{geometry:verifyLayout(native,circuit).ok,project:verifyProjectConstraints(native,circuit).ok});
check('closed-writer cold layout is bound to native disk',document.coldOpenConsistent&&nativeMatchesBoard(native,document.board)&&layoutFingerprint(document.board)===r.layoutFingerprint,document.coldProof);
check('cold native file bytes did not change',document.coldProof?.exactNativeConsistent===true&&document.coldProof.savedNativeSha256===sha(nativeFile(id)),document.coldProof);
check('archive hashes current',reviewFilesCurrent(r),r.projectPath);
const ext=readExternalNetlist(path.resolve('tasks/agent',task.netlist));
check('independent netlist is the actual 149-net input',ext.nets.length===149,ext.nets.length);
for(const net of ext.nets){const actual=[...new Set(native.pads.filter(p=>p.net===net.name).map(p=>p.k))].sort(),expected=[...new Set(net.pins.map(x=>x.replace(/[:.](?=[^:.]+$)/,':')))].sort();check('source net '+net.name,JSON.stringify(actual)===JSON.stringify(expected),{pins:expected.length});}
const P=read(e+'/ai-target-layout.json').positions,components=native.docs.find(x=>x.docType==='PCB').recs.filter(x=>x.type==='COMPONENT');
for(const c of components){const ref=c.body.attrs.Designator,p=P[ref];check('native target pose '+ref,!!p&&Math.abs(c.body.x-p.x)<=.000051&&Math.abs(c.body.y-p.y)<=.000051&&c.body.angle===p.rotation&&c.body.layerId===p.layer,{x:c.body.x,y:c.body.y,rotation:c.body.angle});}
const initPos=Object.fromEntries(initial.components.map(c=>[c.ref,{x:c.x,y:c.y,rotation:c.rotationDeg,layer:c.layerId}]));
check('all imported footprint pads remain geometrically and electrically identical',nativeMatchesBoard(predictPlacementGeometry(native,initPos),initial),'reverse every final native footprint to the actual import pose; compare 504 pad identities, nets and geometry');
const dispatch=ops.filter(x=>x.kind==='geometry-dispatch'),decision=read(e+'/layout-scope-decision.json');
check('77 independent component commands, no bulk layout or copper action',dispatch.length===77&&dispatch.every(x=>x.action==='move_component'),{count:dispatch.length,actions:[...new Set(dispatch.map(x=>x.action))]});
const reviews=ops.filter(x=>x.kind==='layout-review');
check('first and improved native layouts both retained',reviews.length===2&&reviews.every(x=>fs.existsSync(x.projectPath))&&reviews[0].reviewId!==reviews[1].reviewId,reviews.map(x=>x.reviewId));
const first=read(path.join(path.dirname(reviews[0].projectPath),'layout-review.json'));
check('C29 local adjustment reduced the actual native exit proxy',first.layout.geometry.escapeCorridors.cores[0].blockedPads===23&&document.layout.geometry.escapeCorridors.cores[0].blockedPads===19,{before:23,after:19,scope:'finite geometric corridor proxy, not routing proof'});
const firstManifest=read(path.join(path.dirname(reviews[0].projectPath),'version-manifest.json'));
check('retained first layout native files still match original hashes',firstManifest.files.every(f=>sha(f.path)===f.sha256),first.reviewId);
check('execution stays within original cap and deadline',dispatch.length<=decision.budget.maxGeometryActions&&dispatch.every(x=>Date.parse(x.at)<Date.parse(decision.budget.deadline)),decision.budget);
check('no pending write or completed PCB receipt',unresolvedWrites(ops).length===0&&!fs.existsSync(d.receiptFile),state.revision);
check('real saved-precision reconciliation is journaled',ops.some(x=>x.kind==='saved-precision-reconcile'&&fs.existsSync(path.join(d.evidenceDir,x.evidence))),ops.filter(x=>x.kind==='saved-precision-reconcile').map(x=>x.evidence));
for(const event of ops.filter(x=>x.kind==='saved-precision-reconcile')){
  const recovered=read(path.join(d.evidenceDir,event.evidence)),before=read(path.join(d.evidenceDir,recovered.beforeEvidence));
  const poses=Object.fromEntries(recovered.board.components.map(c=>[c.ref,{x:c.x,y:c.y,rotation:c.rotationDeg,layer:c.layerId}]));
  check('reproduce native recovery proof '+event.operationId,savedPlacementPrecisionProof(before.board,recovered.board,before.request,predictPlacementGeometry(native,poses),event.previousHash),event.evidence);
}
check('failed first initialization remains preserved',fs.existsSync('output/interactive-stm32f407-layout-20261028b/interactive-stm32f407-layout-20261028b.eprj3')&&read('runtime/interactive/interactive-stm32f407-layout-20261028b/state.json').status==='FAILED','session-limit initialization failure b');
for(const f of read('runtime/evidence/interactive-phase6-review-20261028a/baseline-manifest.json').filter(x=>['pcb-task.mjs','02-pcb-generator/WORKFLOW.md'].includes(x.path)))check('legacy unchanged '+f.path,sha(f.path)===f.sha256,f.sha256);
const source=path.resolve('tasks/agent',task.source),h=crypto.createHash('sha256');function walk(dir){for(const x of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const f=path.join(dir,x.name);if(x.isDirectory())walk(f);else{h.update(path.relative(source,f).replaceAll('\\','/')+':');h.update(fs.readFileSync(f));h.update('\n');}}}walk(source);check('source project unchanged',h.digest('hex')===state.bindings.sourceHash,state.bindings.sourceHash);
const report={ok:true,taskId:id,at:new Date().toISOString(),checks:rows.length,rows,stage:state.workflow.stage,revision:state.revision,projectPath:state.bindings.projectPath,savedVersionPath:r.projectPath,reviewId:r.reviewId,isPcbVerified:false};
const at=process.argv.indexOf('--output');if(at>=0)fs.writeFileSync(process.argv[at+1],JSON.stringify(report,null,2),{flag:'wx'});console.log(JSON.stringify({...report,rows:undefined},null,2));
