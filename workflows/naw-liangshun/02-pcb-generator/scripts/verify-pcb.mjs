#!/usr/bin/env node
/** Read-only independent acceptance. Exit 0 only when every required gate passes. */
import fs from 'node:fs';
import path from 'node:path';
import {verifyRequiredPcbFile} from '../assets/runtime/scripts/pcb-required-quality.mjs';
const args=process.argv.slice(2),o={};
for(let i=0;i<args.length;i+=2){if(!['--pcb','--input','--cold','--binding','--output'].includes(args[i]) || !args[i+1])throw new Error('用法: --pcb file.epcb2 --input circuit.json --cold cold-verification.json --binding cold-artifact-binding.json [--output report.json]');o[args[i].slice(2)]=path.resolve(args[i+1]);}
if(!o.pcb || !o.input)throw new Error('需要 --pcb 和 --input');
const read=f=>f?JSON.parse(fs.readFileSync(f,'utf8')):undefined;
const evidence=read(o.cold),cold=evidence?.value??evidence;
const report=verifyRequiredPcbFile(o.pcb,read(o.input),{cold,coldBinding:read(o.binding)});
if(o.output){if(fs.existsSync(o.output))throw new Error('保留已有证据，请使用新的 --output 路径');fs.writeFileSync(o.output,JSON.stringify(report,null,2),'utf8');}
console.log(JSON.stringify(report,null,2));
process.exitCode=report.ok?0:1;
