import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const root=path.resolve(import.meta.dirname,'..');
const steps=[
  ['source-registry',['04-rule-merge/merge-rules.mjs']],
  ['compile-rules',['01-workflow-engine/compile-rules.mjs']],
  ['workflow-gates',['01-workflow-engine/verify.mjs']],
  ['injected-scripts',['02-pcb-generator/scripts/check-injected-tdz.mjs']],
  ['static-scan',['05-tests/interactive/static-scan.mjs']],
  ['portable-tests',['05-tests/run-portable.mjs']],
  ['rejection-matrix',['05-tests/interactive/rejection-matrix.mjs']],
  ['fusion-inventory',['05-tests/fusion-inventory.mjs']],
  ['offline-simulation',['02-pcb-generator/scripts/simulate-run.mjs','--input','02-pcb-generator/references/examples/two-channel-filter.json']],
];
const configuredExe=process.env.LCEDA_EXE||(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'02-pcb-generator/assets/runtime/workflow/config.json'),'utf8')).exe||'';}catch{return '';}})();
if(configuredExe&&fs.existsSync(configuredExe))steps.splice(4,0,['local-cli-contract',['02-pcb-generator/scripts/cli-contract.mjs']]);
else console.log('NOT_RUN local-cli-contract: no configured local LCEDA executable; no EDA session was opened.');
let failed=null;
for(const [name,args] of steps){
  console.log('CHECK '+name);
  const result=spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',env:{...process.env,PCB_WORKFLOW_OFFLINE:'1'},maxBuffer:16*1024*1024});
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  if(result.status!==0){failed=name;break;}
}
if(failed){console.error('FAILED: '+failed);process.exitCode=1;}
else console.log('ALL PORTABLE WORKFLOW TESTS PASSED; historical board acceptance is separate and native EDA was not run.');
