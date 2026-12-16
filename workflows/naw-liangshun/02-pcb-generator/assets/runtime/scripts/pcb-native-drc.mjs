/** Decode native DRC categories/objects and map IDs to the actual PCB geometry. */
export function mapNativeDrc(result,geometry){
  const value=result?.value??result;
  if(result?.ok===false||!value||!Array.isArray(value.violations)||typeof value.passed!=='boolean')
    return {schema:'pcb-native-drc-map/v1',status:'NOT_VERIFIED',ok:false,error:'Missing complete native DRC response',categories:[],objects:[]};
  const categories=[],objects=[],invalid=[];
  const pads=new Map((geometry?.pads||[]).map(p=>[p.id,p])),lines=new Map((geometry?.lines||[]).map(p=>[p.id,p])),vias=new Map((geometry?.vias||[]).map(p=>[p.id,p]));
  for(const raw of value.violations){
    let root;try{root=typeof raw==='string'?JSON.parse(raw):raw;}catch{invalid.push('INVALID_CATEGORY_JSON');continue;}
    const start=objects.length;
    const visit=(x,trail=[])=>{
      if(!x||typeof x!=='object'){invalid.push('INVALID_DRC_NODE');return;}
      if(Array.isArray(x.list)){for(const child of x.list)visit(child,[...trail,x.name]);return;}
      const data=x.explanation?.errData||{},ids=x.objs??[data.obj1,data.obj2].filter(Boolean);
      if(!ids.length){invalid.push('MISSING_OBJECT_IDS');return;}
      const mapped=ids.map(id=>{const p=pads.get(id),l=lines.get(id),v=vias.get(id);return {id,kind:p?'PAD':l?'LINE':v?'VIA':'OTHER',...(p?{pad:p.k,ref:p.ref,num:p.num,net:p.net}:{}),...(l?{net:l.net,layer:l.layer}:{}),...(v?{net:v.net,x:v.x,y:v.y}:{})};});
      const position=data.position??x.pos;
      const at=position&&Number.isFinite(position.x)&&Number.isFinite(position.y)?{x:position.x*10,y:position.y*10,unit:'mil'}:null;
      objects.push({category:root.name,type:x.errorObjType??data.obj1Type,net:x.net??data.net,ids,mapped,position:at,layers:data.layerIds||[],sourcePath:trail,explanation:x.explanation?.str});
    };
    visit(root);
    const actualCount=objects.length-start;
    if(Number.isFinite(root.count)&&root.count!==actualCount)invalid.push('CATEGORY_OBJECT_COUNT_MISMATCH:'+root.name);
    categories.push({name:root.name,declaredObjects:root.count,actualObjects:actualCount});
  }
  if(value.count!==categories.length)invalid.push('CATEGORY_COUNT_MISMATCH');
  if(value.passed!==!objects.length)invalid.push('PASS_FLAG_MISMATCH');
  const byNet={},byType={};for(const o of objects){byNet[o.net??'<unknown>']=(byNet[o.net??'<unknown>']||0)+1;byType[o.type??'<unknown>']=(byType[o.type??'<unknown>']||0)+1;}
  return {schema:'pcb-native-drc-map/v1',status:invalid.length?'NOT_VERIFIED':objects.length?'FAILED':'PASSED',ok:!invalid.length&&value.passed&&objects.length===0,
    categoryCount:categories.length,objectCount:objects.length,categories,byNet,byType,objects,invalid,
    scope:'Maps the supplied native response to supplied active geometry; does not itself run DRC or establish cold-open/file-hash binding.'};
}
