/** Explicit body-only exceptions. Pads, holes and copper never inherit them. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import {parseSimpleOutline,outlinePointInset,outlinePolygonInset,outlineSegmentInset} from '../../scripts/pcb-simple-outline.mjs';

const EPS=1e-7;
const finite=values=>values.every(Number.isFinite);
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(value,(_,v)=>object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const keys=(value,allowed,name)=>{
  if(!object(value)||Object.keys(value).some(k=>!allowed.includes(k)))throw Error('Invalid edgeMountAllowances '+name+' fields');
};
const requireText=(value,name)=>{if(typeof value!=='string'||!value.trim())throw Error('Missing edgeMountAllowances '+name);};
export const mechanicalGeometrySha256=value=>hash(stable(value));
export function mechanicalTransform([x,y],pose){
  if(pose.layer===2)y=-y;
  const angle=pose.rotation*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
  return [pose.x+x*c-y*s,pose.y+x*s+y*c];
}
function polygonPath(points){return [points[0][0],points[0][1],'L',...points.slice(1).flat(),...points[0]];}
function simplePolygon(points,name){
  if(!Array.isArray(points)||points.length<4||points.length>128||points.some(p=>!Array.isArray(p)||p.length!==2||!finite(p)))throw Error('Invalid '+name+' polygon');
  const parsed=parseSimpleOutline(polygonPath(points));
  if(!parsed.ok)throw Error('Invalid '+name+' polygon: '+parsed.reason);
  return parsed;
}
const orthogonal=polygon=>polygon.segments.every(s=>Math.abs(s.x1-s.x2)<EPS||Math.abs(s.y1-s.y2)<EPS);
function canonicalPoints(parsed){
  let points=parsed.points.map(p=>p.slice()),changed=true;
  while(changed&&points.length>3){changed=false;for(let i=0;i<points.length;i++){
    const a=points[(i+points.length-1)%points.length],b=points[i],c=points[(i+1)%points.length];
    if(Math.abs((b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0]))<EPS){points.splice(i,1);changed=true;break;}
  }}
  const variants=[];
  for(const seq of [points,[...points].reverse()])for(let i=0;i<seq.length;i++)variants.push(JSON.stringify([...seq.slice(i),...seq.slice(0,i)]));
  return JSON.parse(variants.sort()[0]);
}
export function outlineGeometrySha256(outline){
  const parsed=parseSimpleOutline(outline);return parsed.ok?mechanicalGeometrySha256(canonicalPoints(parsed)):null;
}

export function edgeMountPolicy(input={}, {refs}={}){
  const pcb=input.pcb||input,items=pcb.edgeMountAllowances;
  if(items===undefined)return {configured:false,items:[]};
  if(!Array.isArray(items))throw Error('edgeMountAllowances must be an array');
  const ids=new Set(),boundRefs=new Set(),known=refs&&new Set(refs);
  for(const a of items){
    keys(a,['id','ref','scope','expectedFootprint','expectedOutlineSha256','expectedPose','bodyGeometry','allowedOutsideMaterial','requiredBoardThicknessMil','boardThicknessToleranceMil','reason'],'entry');
    for(const name of ['id','ref','reason'])requireText(a[name],name);
    if(ids.has(a.id)||boundRefs.has(a.ref)||known&&!known.has(a.ref))throw Error('Duplicate or unknown edgeMountAllowances identity '+a.ref);
    ids.add(a.id);boundRefs.add(a.ref);
    if(a.scope!=='body-only')throw Error('edgeMountAllowances scope must be body-only');
    keys(a.expectedFootprint,['uuid','geometrySha256'],'expectedFootprint');
    requireText(a.expectedFootprint.uuid,'footprint uuid');
    if(!sha(a.expectedFootprint.geometrySha256)||!sha(a.expectedOutlineSha256))throw Error('edgeMountAllowances requires footprint/outline SHA-256');
    keys(a.expectedPose,['xMil','yMil','rotationDeg','layerId'],'expectedPose');
    if(!finite([a.expectedPose.xMil,a.expectedPose.yMil,a.expectedPose.rotationDeg])||![1,2].includes(a.expectedPose.layerId))throw Error('Invalid edgeMountAllowances expected pose');
    keys(a.bodyGeometry,['coordinateSpace','polygon','evidence'],'bodyGeometry');
    if(a.bodyGeometry.coordinateSpace!=='footprint-local-mil')throw Error('Body coordinates must be footprint-local-mil');
    const body=simplePolygon(a.bodyGeometry.polygon,'body');
    if(!orthogonal(body))throw Error('edgeMountAllowances supports orthogonal body polygons only');
    keys(a.bodyGeometry.evidence,['path','sha256','locator'],'body evidence');
    requireText(a.bodyGeometry.evidence.path,'evidence path');requireText(a.bodyGeometry.evidence.locator,'evidence locator');
    if(!sha(a.bodyGeometry.evidence.sha256))throw Error('Missing body evidence SHA-256');
    keys(a.allowedOutsideMaterial,['coordinateSpace','polygon'],'allowedOutsideMaterial');
    if(a.allowedOutsideMaterial.coordinateSpace!=='board-mil')throw Error('Allowance coordinates must be board-mil');
    if(!simplePolygon(a.allowedOutsideMaterial.polygon,'allowance').rectangular)throw Error('edgeMountAllowances supports rectangular outside areas only');
    if(!Number.isFinite(a.requiredBoardThicknessMil)||a.requiredBoardThicknessMil<=0)throw Error('edgeMountAllowances needs positive requiredBoardThicknessMil');
    if(a.boardThicknessToleranceMil!==undefined&&(!Number.isFinite(a.boardThicknessToleranceMil)||a.boardThicknessToleranceMil<0||a.boardThicknessToleranceMil>=a.requiredBoardThicknessMil))throw Error('Invalid boardThicknessToleranceMil');
  }
  if(items.length&&(!Number.isFinite(pcb.holeToEdgeClearanceMil)||pcb.holeToEdgeClearanceMil<0))throw Error('edgeMountAllowances needs explicit nonnegative holeToEdgeClearanceMil');
  return {configured:items.length>0,items,holeToEdgeClearanceMil:pcb.holeToEdgeClearanceMil};
}

const inside=(polygon,x,y)=>{
  let hit=false;
  for(let i=0,j=polygon.points.length-1;i<polygon.points.length;j=i++){
    const a=polygon.points[i],b=polygon.points[j];
    if((a[1]>y)!==(b[1]>y)&&x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])hit=!hit;
  }
  return hit;
};
function cells(polygons,visit){
  const xs=[...new Set(polygons.flatMap(p=>p.points.map(q=>q[0])))].sort((a,b)=>a-b),ys=[...new Set(polygons.flatMap(p=>p.points.map(q=>q[1])))].sort((a,b)=>a-b);
  // Every boundary is on a subdivision line; membership is constant in each open cell.
  for(let i=1;i<xs.length;i++)for(let j=1;j<ys.length;j++){
    const x=(xs[i-1]+xs[i])/2,y=(ys[j-1]+ys[j])/2;
    if(visit(polygons.map(p=>inside(p,x,y)),{x0:xs[i-1],x1:xs[i],y0:ys[j-1],y1:ys[j]})===false)return false;
  }
  return true;
}
export function bodyOutsideAllowanceProof(bodyPoints,outline,allowancePoints){
  let body,allowance;
  try{body=simplePolygon(bodyPoints,'body');allowance=simplePolygon(allowancePoints,'allowance');}catch(e){return {ok:false,status:'NOT_VERIFIED',reason:e.message};}
  const board=parseSimpleOutline(outline);
  if(!board.ok||!orthogonal(board)||!orthogonal(body)||!allowance.rectangular)return {ok:false,status:'NOT_VERIFIED',reason:'Only simple orthogonal board/body and rectangular allowance are supported'};
  if(board.points.length>128)return {ok:false,status:'NOT_VERIFIED',reason:'Outline subdivision budget exceeded'};
  const bb=board.bbox,ab=allowance.bbox;
  const opensOutside=ab.x0<=bb.x0+EPS||ab.x1>=bb.x1-EPS||ab.y0<=bb.y0+EPS||ab.y1>=bb.y1-EPS;
  const contactsBoard=board.segments.some(s=>Math.abs(s.x1-s.x2)<EPS
    ? (Math.abs(s.x1-ab.x0)<EPS||Math.abs(s.x1-ab.x1)<EPS)&&Math.min(Math.max(s.y1,s.y2),ab.y1)-Math.max(Math.min(s.y1,s.y2),ab.y0)>EPS
    : (Math.abs(s.y1-ab.y0)<EPS||Math.abs(s.y1-ab.y1)<EPS)&&Math.min(Math.max(s.x1,s.x2),ab.x1)-Math.max(Math.min(s.x1,s.x2),ab.x0)>EPS);
  if(!opensOutside||!contactsBoard)return {ok:false,status:'FAIL',reason:'Allowance must meet an external board edge or open recess'};
  let outsideArea=0,escapedCell=null,materialCell=null;
  cells([body,board,allowance],([inBody,inBoard,inAllowance],cell)=>{
    if(inBoard&&inAllowance&&!materialCell)materialCell=cell;
    if(inBody&&!inBoard){outsideArea+=(cell.x1-cell.x0)*(cell.y1-cell.y0);if(!inAllowance&&!escapedCell)escapedCell=cell;}
  });
  const ok=!escapedCell&&!materialCell;
  return {ok,status:ok?'PASS':'FAIL',method:'exact-orthogonal-cell-subdivision',outsideAreaMil2:outsideArea,
    ...(escapedCell?{reason:'Body leaves the explicit outside area',escapedCell}:materialCell?{reason:'Allowance overlaps board material',materialCell}:{})};
}

export function nativeStackupThickness(stackup){
  if(!stackup||stackup.source!=='PCB_Layer.getStackup'||!Number.isFinite(stackup.totalThickness)||stackup.totalThickness<=0)return null;
  const factor={mil:1,mm:1/0.0254}[stackup.unit];
  return factor?stackup.totalThickness*factor:null;
}
const shapeInset=(outline,shape,pose)=>{
  if(shape.kind==='polygon')return outlinePolygonInset(outline,shape.points.map(p=>mechanicalTransform(p,pose)));
  if(!Number.isFinite(shape.radiusMil)||shape.radiusMil<=0)return null;
  if(shape.kind==='circle'){const [x,y]=mechanicalTransform(shape.center,pose),d=outlinePointInset(outline,x,y);return d===null?null:d-shape.radiusMil;}
  if(shape.kind==='capsule'){
    const a=mechanicalTransform(shape.start,pose),b=mechanicalTransform(shape.end,pose);
    return outlineSegmentInset(outline,{x1:a[0],y1:a[1],x2:b[0],y2:b[1]},shape.radiusMil);
  }
  return null;
};
export function checkEdgeMountAllowance({policy,ref,pose,outline,mechanical,edgeClearanceMil=0}){
  const allowance=policy?.items?.find(a=>a.ref===ref);
  if(!allowance)return {configured:false,ok:true,checks:[]};
  const checks=[],add=(rule,status,detail={})=>checks.push({rule:rule+':'+ref,status,...detail});
  const expected=allowance.expectedPose,poseMatches=finite([pose?.x,pose?.y,pose?.rotation])&&Math.abs(pose.x-expected.xMil)<=.000051&&Math.abs(pose.y-expected.yMil)<=.000051
    &&Math.abs((((pose.rotation-expected.rotationDeg)%360)+540)%360-180)<=.000001&&pose.layer===expected.layerId;
  const binding=poseMatches&&mechanical?.ref===ref&&mechanical?.footprintUuid===allowance.expectedFootprint.uuid&&mechanical?.footprintGeometrySha256===allowance.expectedFootprint.geometrySha256
    &&outlineGeometrySha256(outline)===allowance.expectedOutlineSha256&&mechanical?.actualOutlineSha256===allowance.expectedOutlineSha256&&mechanical?.uniqueRef===true;
  let evidence=false,evidenceError;
  try{evidence=hash(fs.readFileSync(allowance.bodyGeometry.evidence.path))===allowance.bodyGeometry.evidence.sha256;}catch(e){evidenceError=e.message;}
  add('EDGE_MOUNT_BINDING',!mechanical||evidenceError?'NOT_VERIFIED':binding&&evidence?'PASS':'FAIL',{poseMatches,evidenceMatches:evidence,...(evidenceError?{reason:evidenceError}:{})});
  const body=allowance.bodyGeometry.polygon.map(p=>mechanicalTransform(p,pose));
  const proof=bodyOutsideAllowanceProof(body,outline,allowance.allowedOutsideMaterial.polygon);
  add('BODY_ALLOWANCE',proof.status,proof);
  const actualThicknessMil=nativeStackupThickness(mechanical?.nativeStackup),tolerance=allowance.boardThicknessToleranceMil??.0001;
  add('BOARD_THICKNESS',actualThicknessMil===null?'NOT_VERIFIED':Math.abs(actualThicknessMil-allowance.requiredBoardThicknessMil)<=tolerance?'PASS':'FAIL',
    {actualThicknessMil,requiredMil:allowance.requiredBoardThicknessMil,toleranceMil:tolerance});
  for(const [kind,rule,clearance] of [['pads','PAD_MATERIAL_CONTAINMENT',edgeClearanceMil],['holes','HOLE_MATERIAL_CONTAINMENT',policy.holeToEdgeClearanceMil]]){
    const shapes=mechanical?.[kind],failures=[],unknown=[];
    if(!mechanical?.complete||!Array.isArray(shapes)||kind==='pads'&&!shapes.length)unknown.push({reason:mechanical?.reason||'Mechanical geometry incomplete'});
    for(const shape of shapes||[]){
      if(shape.status==='NOT_VERIFIED'){unknown.push({id:shape.id,reason:shape.reason});continue;}
      const inset=shapeInset(outline,shape,pose);
      if(!Number.isFinite(inset))unknown.push({id:shape.id,reason:'Unsupported material geometry'});
      else if(inset+EPS<clearance)failures.push({id:shape.id,insetMil:inset,requiredMil:clearance});
    }
    add(rule,unknown.length?'NOT_VERIFIED':failures.length?'FAIL':'PASS',{failures,unknown,count:shapes?.length??null});
  }
  return {configured:true,id:allowance.id,ref,ok:checks.every(c=>c.status==='PASS'),checks,bodyPoints:body};
}
