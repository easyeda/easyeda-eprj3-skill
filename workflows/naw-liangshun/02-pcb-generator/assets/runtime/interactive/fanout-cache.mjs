/** Reuse only native-bound, layout-dependent reservations. Copper coverage is always checked on the fresh board. */
import fs from 'node:fs';
import path from 'node:path';
import {sha256,stableStringify} from './protocol.mjs';
import {bindFanoutRules,needsNativeHoleBinding} from './fanout.mjs';
import {taskDirs,writeJson} from './task.mjs';
import {saveForFinishing,readBoundNative} from './finishing.mjs';
import {projectCircuit} from './layout.mjs';

const tree=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?tree(path.join(dir,e.name)):
  /\.(mjs|json)$/.test(e.name)?[path.join(dir,e.name)]:[]);
// Loaded once per command. Include planner dependencies and rule data, not just the top-level function.
let loadedImplementationKey;
export function planningImplementationKey(){
  if(!loadedImplementationKey){
    const dirs=['.','../scripts','../workflow/lib','../design-rules-json'].map(p=>path.resolve(import.meta.dirname,p));
    const files=dirs.flatMap(tree).concat([path.join(import.meta.dirname,'fanout.mjs'),import.meta.filename,
      path.resolve(import.meta.dirname,'../../../references/design-rules/project-policy.json')]).sort();
    loadedImplementationKey=sha256(stableStringify(files.map(f=>[f,sha256(fs.readFileSync(f))])));
  }
  return loadedImplementationKey;
}
export function fanoutCacheKey(taskId,board,circuit,implementation=planningImplementationKey()) {
  return sha256(stableStringify({schema:'native-fanout-cache/v1',taskId,implementation,circuit,
    project:board.project,outline:board.outline,copperLayers:board.copperLayers,
    copperKeepouts:board.footprintBoundaries?.copperKeepouts??null,
    components:(board.components||[]).map(c=>({ref:c.ref,componentId:c.componentId,x:c.x,y:c.y,
      rotationDeg:c.rotationDeg,layerId:c.layerId,pads:c.pads}))}));
}

/** Synchronous consumers may only reuse a complete, current native-bound reservation. */
export function readCachedFanoutRules({taskId,board,rules,circuit,file,implementation}) {
  if(board.readIntegrity?.complete===false)throw Error('不完整读回不能使用出口缓存');
  const key=fanoutCacheKey(taskId,board,circuit,implementation);
  let record;
  try{record=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
  return record?.schema==='native-fanout-cache/v1'&&record.key===key&&record.binding?.ok===true
    &&record.sha256===sha256(stableStringify({key:record.key,binding:record.binding}))
    ? {...rules,fanoutBinding:record.binding}:null;
}

/** acquireNative must save and readBoundNative on a cache miss; it is never called for a hit. */
export async function cachedFanoutRules({taskId,board,rules,circuit,file,acquireNative,implementation}) {
  if(!rules.signalFanout&&!rules.groundAccess&&!needsNativeHoleBinding(board))return {rules,cache:'DISABLED'};
  if(board.readIntegrity?.complete===false)throw Error('不完整读回不能使用出口缓存');
  const hit=readCachedFanoutRules({taskId,board,rules,circuit,file,implementation});
  if(hit)return {rules:hit,cache:'HIT'};
  const key=fanoutCacheKey(taskId,board,circuit,implementation);
  const raw=await acquireNative();
  const bound=bindFanoutRules(board,rules,raw,circuit);
  if(bound.fanoutBinding?.ok){
    const binding=bound.fanoutBinding;
    writeJson(file,{schema:'native-fanout-cache/v1',key,binding,sha256:sha256(stableStringify({key,binding})),createdAt:new Date().toISOString()});
  }
  return {rules:bound,cache:'MISS'};
}

export async function prepareFanoutRules(taskId,board,rules,constraints,{sourceOnly=false}={}) {
  if(sourceOnly)rules={...rules,signalFanout:false,groundAccess:false};
  if(!rules.signalFanout&&!rules.groundAccess&&!needsNativeHoleBinding(board))return {rules,cache:'DISABLED'};
  return cachedFanoutRules({taskId,board,rules,circuit:projectCircuit(taskId,constraints),
    file:path.join(taskDirs(taskId).candidatesDir,sourceOnly?'native-hole-cache.json':'native-fanout-cache.json'),
    acquireNative:async()=>{await saveForFinishing(taskId);return readBoundNative(taskId,board).raw;}});
}
