import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fusionSuggestion } from '../assets/runtime/interactive/fusion.mjs';
import { buildRules } from '../assets/runtime/interactive/guard.mjs';

export function runFusionPlan(context,request,options = {}) {
  if (context?.schema !== 'pcb-fusion-context/v1') throw Error('Expected pcb-fusion-context/v1');
  return fusionSuggestion(context.board,request,buildRules(context.constraints),options);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2), options = {};
    for (let i=0;i<argv.length;i+=2) { if (!['--context','--request','--output'].includes(argv[i]) || !argv[i+1]) throw Error('Use --context context.json --request request.json [--output result.json]'); options[argv[i].slice(2)] = argv[i+1]; }
    const read = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    const result = runFusionPlan(read(options.context),read(options.request));
    if (options.output) { if (!options.output.endsWith('.json')) throw Error('Output must be offline JSON'); fs.writeFileSync(options.output,JSON.stringify(result,null,2),{flag:'wx'}); }
    console.log(JSON.stringify(result,null,2)); process.exitCode = result.ok === false ? 2 : 0;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
