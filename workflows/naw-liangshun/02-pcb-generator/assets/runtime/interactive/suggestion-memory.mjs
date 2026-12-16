/** Derived failure memo only. Fresh observation and executor admission are never skipped. */
import fs from 'node:fs';
import {physicalHash,writeJson} from './task.mjs';
import {sha256,stableStringify} from './protocol.mjs';
export function suggestionFailureKey(board,request,constraints,implementation){
  return sha256(stableStringify({board:physicalHash(board,{nativePrecision:true}),request,constraints,implementation}));
}
export function memoizedFailure({file,board,request,constraints,implementation,generate}){
  const key=suggestionFailureKey(board,request,constraints,implementation);let entries=[];
  try{const r=JSON.parse(fs.readFileSync(file,'utf8'));if(r.schema==='pcb-suggestion-failures/v1'&&Array.isArray(r.entries))entries=r.entries;}catch{ /* Missing/corrupt derived data never authorizes a write. */ }
  const found=entries.find(e=>e.key===key&&e.result?.ok===false&&e.hash===sha256(stableStringify(e.result)));
  if(found)return {...found.result,failureMemo:{hit:true,key,note:'实际板、请求、约束和实现均未变化；复用失败解释，请调整折点/范围或预算'}};
  const result=generate();
  if(result.ok===false){
    const entry={key,result,hash:sha256(stableStringify(result)),at:new Date().toISOString()};
    writeJson(file,{schema:'pcb-suggestion-failures/v1',entries:[entry,...entries.filter(e=>e.key!==key)].slice(0,32)});
  }
  return {...result,failureMemo:{hit:false,key}};
}
