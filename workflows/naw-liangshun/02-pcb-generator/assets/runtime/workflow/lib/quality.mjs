/** PCB 终验必须同时取得通过状态与零错误读数；缺失证据按失败处理。 */
export const pcbDrcIsClean = (drc) => drc?.passed === true
  && drc.count === 0 && !drc.error;

/** Only layout may retain explicit unconnected-pad DRC; other/missing evidence fails. */
export function pcbLayoutDrcIsClean(p){
  if(!p||p.drcErr||typeof p.drcPassed!=='boolean'||!Number.isInteger(p.drcCount)||p.drcCount<0
    ||!Array.isArray(p.drcViolations)||p.drcEntries!==p.drcViolations.length||!p.drcPassed&&p.drcCount===0)return false;
  return p.drcViolations.every(row=>{try{
    const root=typeof row==='string'?JSON.parse(row):row;if(root?.name!=='Connection Error')return false;
    let leaves=0;const walk=x=>{if(!x||typeof x!=='object')return true;
      if(x.errorType){leaves++;if(!['Connection Error','No Connection'].includes(x.errorType))return false;}
      return Object.values(x).every(v=>Array.isArray(v)?v.every(walk):walk(v));
    };return walk(root)&&leaves>0;
  }catch{return false;}});
}

/** Incremental layout review uses the same strict leaf-level DRC classification. */
export function layoutDrcEvidence(board){
  const rows=board?.drc;
  if(board?.drcError||board?.drcUnavailable||!Array.isArray(rows))return {ok:false,status:'NOT_VERIFIED',reason:'缺少完整原生DRC明细'};
  let count=0;
  // One error record can repeat its type in explanation.errData. Count the
  // record once. pcbLayoutDrcIsClean still traverses *all* descendants below,
  // so an embedded clearance/short violation cannot hide in that metadata.
  const walk=x=>{if(!x||typeof x!=='object')return;if(x.errorType){count++;return;}for(const v of Object.values(x))if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')walk(v);};
  try{rows.forEach(row=>walk(typeof row==='string'?JSON.parse(row):row));}catch{return {ok:false,status:'NOT_VERIFIED',reason:'原生DRC明细无法解析'};}
  const ok=pcbLayoutDrcIsClean({drcPassed:count===0,drcCount:count,drcViolations:rows,drcEntries:rows.length});
  return {ok,status:ok?'PASS':'FAIL',connectionErrors:ok?count:null,reason:ok?'仅未连接问题或零错误':'混入非连接错误或不完整DRC结构'};
}
