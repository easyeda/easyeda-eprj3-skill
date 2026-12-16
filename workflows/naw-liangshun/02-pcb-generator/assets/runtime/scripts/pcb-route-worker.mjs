/**
 * 离线布线子进程：读参数 JSON → pcbRoute → 写结果 JSON。
 * 阶段 05 用它把多个布线种子并行跑在多核上（单个种子是纯 CPU 计算，约 4-8 分钟）。
 * 用法：node pcb-route-worker.mjs <args.json> <result.json>
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import { routeWithRepair } from './pcb-route-repair.mjs';

const [argsFile, outFile] = process.argv.slice(2);
const a = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
a.progressFile=outFile.replace(/\.json$/, '-progress.jsonl');
const log = console.log;
console.log = () => {};
const t = Date.now();
const inputSha256=createHash('sha256').update(fs.readFileSync(argsFile)).digest('hex');
const dependencyFiles=[...fs.readdirSync(new URL('.',import.meta.url)).filter(f=>f.endsWith('.mjs')).sort(),
  '../design-rules-json/clearance-rules.json','../design-rules-json/pcb-routing-quality-rules.json','../../../references/design-rules/project-policy.json'];
const dependencies=dependencyFiles.map(name=>({name,sha256:createHash('sha256').update(fs.readFileSync(new URL(name,import.meta.url))).digest('hex')}));
const engineSha256=createHash('sha256').update(JSON.stringify(dependencies)).digest('hex');
const checkpointFile=outFile.replace(/\.json$/,'-checkpoint.json');
const r = routeWithRepair(a,{onCheckpoint:candidate=>{
  fs.writeFileSync(checkpointFile+'.tmp',JSON.stringify({schema:'pcb-route-checkpoint/v1',inputSha256,engineSha256,dependencies,acceptance:'NOT_VERIFIED',wallMs:Date.now()-t,...candidate}),'utf8');
  fs.renameSync(checkpointFile+'.tmp',checkpointFile);
},onAttempt:(candidate,attempt)=>fs.writeFileSync(outFile.replace(/\.json$/,`-attempt-${attempt.attempt}.json`),JSON.stringify({...candidate,attempt}),'utf8')});
console.log = log;
fs.writeFileSync(outFile, JSON.stringify({ ...r, wallMs: Date.now() - t }), 'utf8');
