/** Independent native audit: reuse all ground/netlist/hash checks and add actual FILL geometry proof. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { nativePcbGeometry } from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import { verifyRequiredPcbQuality } from '../../02-pcb-generator/assets/runtime/scripts/pcb-required-quality.mjs';
import { readExternalNetlist } from '../../02-pcb-generator/scripts/from-project.mjs';
import { taskDirs } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

const id=process.argv[2]||'interactive-phase3-filter-20261028a';
assert.match(id,/^interactive-phase3-[a-z0-9_-]+$/);
const outputAt=process.argv.indexOf('--output'),output=outputAt<0?null:process.argv[outputAt+1];
process.argv=[process.argv[0],process.argv[1],id];
await import('./phase2-audit.mjs');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8')),dirs=taskDirs(id),state=read(dirs.stateFile);
const task=read(path.resolve('tasks/agent',id+'.json')),constraints=read(path.resolve('tasks/agent',task.constraints));
const native=nativePcbGeometry(path.join(state.bindings.targetDir,'pcb/PCB1.epcb2'));
const fin=read(path.join(dirs.evidenceDir,'finalize.json'));
const outline=native.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='POLY'&&r.body.layerId===11);
assert.equal(outline.length,1);
const nums=outline[0].body.path.filter(Number.isFinite),xs=nums.filter((_,i)=>i%2===0),ys=nums.filter((_,i)=>i%2===1);
native.bounds={minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)};
native.outlineSegs=Array.from({length:nums.length/2-1},(_,i)=>({x1:nums[i*2],y1:nums[i*2+1],x2:nums[i*2+2],y2:nums[i*2+3]}));
const external=readExternalNetlist(path.resolve('tasks/agent',task.netlist));
const circuit={pcb:constraints.pcb,nets:external.nets};
const quality=verifyRequiredPcbQuality(native,circuit,{requireCold:false,
  teardropOptions:{minimumClearanceMil:constraints.pcb.clearanceMil+.1001,edgeClearanceMil:constraints.pcb.edgeClearanceMil+.1001}});
const proof=quality.checks.find(c=>c.rule==='TEARDROP_GEOMETRY');
const rows=[],check=(name,ok,detail)=>{rows.push({name,ok,detail});assert.equal(ok,true,name+': '+JSON.stringify(detail));};
check('all applicable native junction directions have actual teardrop copper',proof.status==='PASS'&&proof.applicable>0
  &&proof.covered===proof.applicable&&proof.coveragePct===100,proof);
check('native FILL counts match cold EDA readback',native.solidFills.length===fin.counts.solidFills,native.solidFills.length);
check('cold receipt includes verified TEARDROP and leaves remaining seven items NOT_RUN',fin.verified.includes('TEARDROP')
  &&fin.checks.TEARDROP.status==='PASS'&&fin.notRun.length===7&&fin.notVerified.length===0,fin.notRun);
check('receipt remains partial',fin.finalStatus==='PARTIAL_VERIFIED',fin.finalStatus);
check('no residual native TEARDROP primitive hidden from the API reader',native.tears.length===0,native.tears.length);
const report={ok:true,taskId:id,at:new Date().toISOString(),baseAudit:'phase2-audit.mjs (netlist, ground, native objects and SHA256)',
  additionalChecks:rows.length,rows,proof,scope:'Actual solid-FILL equivalent teardrops with project clearance and native board edge; no Gerber/DFM claim'};
if(output)fs.writeFileSync(output,JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify(report,null,2));
