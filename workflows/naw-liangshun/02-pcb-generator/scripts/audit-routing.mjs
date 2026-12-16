/** Read-only native routing audit. Never opens EDA or edits a project/receipt. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {nativePcbGeometry} from '../assets/runtime/scripts/pcb-native-geometry.mjs';
import {inspectNativeRoutingQuality} from '../assets/runtime/interactive/routing-quality.mjs';
import {placementPolicy} from '../assets/runtime/workflow/lib/placement-geometry.mjs';
const args={};
for(let i=2;i<process.argv.length;i+=2){
  const key=process.argv[i],value=process.argv[i+1];
  if(!['--pcb','--constraints','--output'].includes(key)||!value||args[key])throw Error('用法：node 02-pcb-generator/scripts/audit-routing.mjs --pcb <原生.epcb2> --constraints <项目约束.json> --output <新报告.json>');
  args[key]=value;
}
if(!args['--pcb']||!args['--constraints']||!args['--output'])throw Error('必须提供 --pcb、--constraints 和 --output');
const file=path.resolve(args['--pcb']),constraintsFile=path.resolve(args['--constraints']),reportFile=path.resolve(args['--output']);
if(fs.existsSync(reportFile))throw Error('报告已存在，请使用新名称以保留证据');
const constraints=JSON.parse(fs.readFileSync(constraintsFile,'utf8').replace(/^\uFEFF/,'')),policy=placementPolicy(constraints.pcb||constraints);
const raw=nativePcbGeometry(file),proof=inspectNativeRoutingQuality(raw,{edgeClearanceMil:policy.edgeClearanceMil});
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const report={schema:'pcb-offline-routing-audit/v1',at:new Date().toISOString(),pcb:file,pcbSha256:sha(file),constraintsFile,
  constraintsSha256:sha(constraintsFile),native:{lines:raw.lines.length,vias:raw.vias.length},...proof,
  notRun:['NATIVE_DRC','COLD_OPEN','CONNECTIVITY','IMPEDANCE','DFM'],note:'只读磁盘审查，不能替代真机验收，也不会修改旧收据'};
fs.mkdirSync(path.dirname(reportFile),{recursive:true});fs.writeFileSync(reportFile,JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify({report:reportFile,ok:proof.ok,status:proof.status,native:report.native,
  checks:proof.checks?.map(c=>({rule:c.rule,status:c.status,violations:c.violations?.length}))},null,2));
process.exitCode=proof.ok?0:1;
