/** Offline evidence only. No task state, EDA session, review or native writer is opened. */
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {planBundleMeander,verifyBundleMeanderPlan} from '../assets/runtime/interactive/bundle-meander.mjs';

export const readBundleJson=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
export function writeBundleMeanderPlan(file,plan){
 const full=path.resolve(file);
 if(path.extname(full).toLowerCase()!=='.json')throw Error('Offline output must be a new JSON evidence file');
 fs.mkdirSync(path.dirname(full),{recursive:true});
 fs.writeFileSync(full,JSON.stringify(plan,null,2)+'\n',{encoding:'utf8',flag:'wx'});
 return full;
}
export function bundleMeanderSummary(plan,file){
 return {file,ok:plan.ok,code:plan.code,scope:plan.scope,planSha256:plan.planSha256,
  binding:plan.bindings,serialOrder:plan.execution?.serialOrder??[],nativeAuthorization:'NOT_GRANTED',
  spreadMil:plan.final?.spreadMil,minimumInterNetGapMil:plan.final?.minimumInterNetGapMil,
  routes:(plan.selected??[]).map(r=>({net:r.net,beforeMil:r.beforeMil,afterMil:r.afterMil,
   segments:r.segments.length,retainedVias:r.retainedViaIds.length,waves:r.motif.count,amplitudeMil:r.motif.amplitudeMil})),
  missing:plan.missing,stats:plan.stats};
}
export function runBundleMeanderOffline(argv){
 const {values}=parseArgs({args:argv,allowPositionals:false,options:{
  context:{type:'string'},request:{type:'string'},output:{type:'string'},'check-plan':{type:'string'},help:{type:'boolean'}}});
 if(values.help){console.log('node plan-bundle-meander.mjs --context snapshot.json --request request.json --output NEW-plan.json\n'
  +'node plan-bundle-meander.mjs --context snapshot.json --check-plan plan.json --output NEW-checked.json');return 0;}
 if(!values.context||!values.output||(!values.request&&!values['check-plan']))
  throw Error('Explicit --context, --request (or --check-plan) and new --output are required');
 const context=readBundleJson(path.resolve(values.context));
 if(context.schema!=='pcb-bundle-meander-context/v1')throw Error('A pcb-bundle-meander-context/v1 snapshot is required');
 const {board,raw,circuit,binding}=context,args={board,raw,circuit,binding};
 if(values.request)args.request=readBundleJson(path.resolve(values.request));
 const plan=values['check-plan']?verifyBundleMeanderPlan({...args,plan:readBundleJson(path.resolve(values['check-plan']))}):planBundleMeander(args);
 const file=writeBundleMeanderPlan(values.output,plan);console.log(JSON.stringify(bundleMeanderSummary(plan,file),null,2));
 return plan.ok?0:2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{process.exitCode=runBundleMeanderOffline(process.argv.slice(2));}
 catch(error){console.error(JSON.stringify({ok:false,code:error.code??'OFFLINE_PLAN_ERROR',error:error.message,detail:error.detail}));process.exitCode=1;}
}
