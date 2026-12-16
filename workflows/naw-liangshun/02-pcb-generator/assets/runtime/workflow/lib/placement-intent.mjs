/** Project-declared placement regions and component-free routing space.
 * These are 2D placement constraints, never a proof of electrical routability.
 * No device names, project coordinates or automatic board profiles live here.
 */
import {validBox,boxInside,rectangularKeepoutConflict,PLACEMENT_EPS} from './placement-geometry.mjs';

const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
function keys(value,allowed,label){
  if(!object(value))throw Error(label+' 须为对象');
  for(const key of Object.keys(value))if(!allowed.includes(key))throw Error(label+' 未知字段: '+key);
}
function bounds(value,label){
  keys(value,['x0','x1','y0','y1'],label);
  if(!validBox(value))throw Error(label+' 须为非退化的有限 mil 矩形');
  return {...value};
}
function nonnegative(value,label){if(!Number.isFinite(value)||value<0)throw Error(label+' 须为非负有限数值');return value;}
function refList(value,label,known,{empty=false}={}){
  if(!Array.isArray(value)||!empty&&!value.length||new Set(value).size!==value.length
    ||value.some(r=>typeof r!=='string'||!r.trim()||known&&!known.has(r)))throw Error(label+' 须引用不同的当前工程器件');
  return [...value];
}
export function placementIntentPolicy(input={},refs){
  const pcb=input.pcb||input,known=refs?new Set(refs):null,ids=new Set();
  const list=(key,convert)=>{
    const value=pcb[key]===undefined?[]:pcb[key];if(!Array.isArray(value))throw Error(key+' 须为数组');
    return value.map((v,i)=>{
      if(!object(v)||typeof v.id!=='string'||!v.id.trim()||v.id.length>80||ids.has(v.id))throw Error(key+' 需要唯一非空 id');
      ids.add(v.id);return convert(v,key+'['+i+']');
    });
  };
  const regions=list('placementRegions',(r,label)=>{
    keys(r,['id','refs','bounds','mode','weight','reason'],label);
    const mode=r.mode??'prefer';if(!['hard','prefer'].includes(mode))throw Error(label+'.mode 须为 hard/prefer');
    if(r.reason!=null&&typeof r.reason!=='string')throw Error(label+'.reason 须为文字');
    return {id:r.id,refs:refList(r.refs,label+'.refs',known),bounds:bounds(r.bounds,label+'.bounds'),mode,
      weight:nonnegative(r.weight??1,label+'.weight'),reason:r.reason??null};
  });
  const keepouts=list('placementKeepouts',(r,label)=>{
    keys(r,['id','bounds','allowRefs','layers','marginMil','reason'],label);
    const layers=r.layers??[1,2];
    if(!Array.isArray(layers)||!layers.length||new Set(layers).size!==layers.length||layers.some(l=>![1,2].includes(l)))throw Error(label+'.layers 须为顶/底装配面 1/2');
    if(r.reason!=null&&typeof r.reason!=='string')throw Error(label+'.reason 须为文字');
    return {id:r.id,bounds:bounds(r.bounds,label+'.bounds'),allowRefs:refList(r.allowRefs??[],label+'.allowRefs',known,{empty:true}),
      layers:[...layers],marginMil:nonnegative(r.marginMil??0,label+'.marginMil'),reason:r.reason??null};
  });
  return {configured:!!(regions.length||keepouts.length),regions,keepouts};
}

/** Full conservative envelope, with offsets, rotation and face already applied. */
export function evaluatePlacementIntent(policy,node){
  if(!policy.configured)return {ok:true,violations:[],preferences:[],costMil:0,costMil2:0};
  const {ref,box,layer,through}=node,violations=[],preferences=[];
  if(!validBox(box)||![1,2].includes(layer))return {ok:false,violations:[{rule:'PLACEMENT_INTENT_GEOMETRY',component:ref}],preferences,costMil:0,costMil2:0};
  for(const r of policy.regions.filter(r=>r.refs.includes(ref))){
    const dx=Math.max(0,r.bounds.x0-box.x0,box.x1-r.bounds.x1),dy=Math.max(0,r.bounds.y0-box.y0,box.y1-r.bounds.y1);
    const outsideDistanceMil=Math.hypot(dx,dy),inside=boxInside(r.bounds,box);
    const detail={component:ref,region:r.id,mode:r.mode,box,bounds:r.bounds,outsideDistanceMil,weight:r.weight,reason:r.reason};
    if(r.mode==='hard'&&!inside)violations.push({rule:'PLACEMENT_REGION',...detail});
    if(r.mode==='prefer')preferences.push({...detail,costMil:r.weight*outsideDistanceMil,costMil2:r.weight*outsideDistanceMil**2});
  }
  for(const r of policy.keepouts){
    if(r.allowRefs.includes(ref)||!through&&!r.layers.includes(layer))continue;
    if(rectangularKeepoutConflict(box,r.bounds,r.marginMil))violations.push({rule:'PLACEMENT_KEEPOUT',component:ref,keepout:r.id,box,bounds:r.bounds,layers:r.layers,marginMil:r.marginMil,reason:r.reason});
  }
  return {ok:!violations.length,violations,preferences,costMil:preferences.reduce((s,p)=>s+p.costMil,0),costMil2:preferences.reduce((s,p)=>s+p.costMil2,0)};
}
export function auditPlacementIntent(policy,nodes){
  const results=nodes.map(n=>evaluatePlacementIntent(policy,n));
  const violations=results.flatMap(r=>r.violations),preferences=results.flatMap(r=>r.preferences);
  return {ok:!violations.length,configured:policy.configured,violations,preferences,
    scope:'显式矩形区域与器件占位禁区；软偏好偏离不当作硬违规；不证明通道布通、参考平面或电气性能'};
}
export function validatePlacementIntentRefs(policy,refs){
  const known=new Set(refs),declared=[...policy.regions.flatMap(r=>r.refs),...policy.keepouts.flatMap(r=>r.allowRefs)];
  const missing=[...new Set(declared.filter(r=>!known.has(r)))];
  return {ok:!missing.length,missing};
}

/** Add a bounded, envelope-aware region sample set; retain electrical seeds.
 * A serviced capacitor must not lose its power-pin target to a region centroid.
 */
export function regionPlacementSamples(policy,ref,local){
  const out=[],divisions=6;
  if(!validBox(local))return out;
  for(const r of policy.regions.filter(r=>r.refs.includes(ref))){
    const x0=r.bounds.x0-local.x0,x1=r.bounds.x1-local.x1,y0=r.bounds.y0-local.y0,y1=r.bounds.y1-local.y1;
    if(x1<x0-PLACEMENT_EPS||y1<y0-PLACEMENT_EPS)continue;
    for(let i=0;i<=divisions;i++)for(let j=0;j<=divisions;j++)out.push({x:x0+(x1-x0)*i/divisions,y:y0+(y1-y0)*j/divisions,region:r.id});
  }
  return out;
}
