/** Explicit project setup and its native readback; generated seeds never become user preferences. */
import { ProtocolError } from './protocol.mjs';
import { sameOutline } from '../workflow/lib/project-constraints.mjs';
import { parseSimpleOutline } from '../scripts/pcb-simple-outline.mjs';
import {edgeMountPolicy,checkEdgeMountAllowance} from '../workflow/lib/edge-mount-allowances.mjs';
import {boardThicknessDeclaration,verifyBoardThickness} from '../workflow/lib/board-thickness.mjs';
import {placementOnlyDeclaration,placementOnlyResult} from './placement-only.mjs';
import {diagnosticThicknessRoutingDeclaration,diagnosticThicknessInitialization} from './diagnostic-thickness-routing.mjs';
const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
const angle=d=>((d%360)+360)%360;

export function buildInitialization(constraints, { layers, refs, taskId } = {}) {
  const pcb=constraints.pcb||constraints, known=refs&&new Set(refs);
  let boardThickness;
  try { boardThickness=boardThicknessDeclaration(pcb); } catch(error) { fail(error.message); }
  const placementOnly=placementOnlyDeclaration(pcb,{taskId});
  const diagnosticThickness=diagnosticThicknessRoutingDeclaration(pcb,{taskId});
  let edgeMount;
  try{edgeMount=edgeMountPolicy(pcb,{refs});}catch(e){fail(e.message);}
  const requested=layers??pcb.layers;
  if(requested!=null && requested!=='auto' && ![2,4].includes(requested))fail('初始化仅支持声明的 2/4 铜层');
  const positions=pcb.positions||{}, rotations=pcb.rotations||{}, componentLayers=pcb.componentLayers||{}, lockedRefs=pcb.lockedRefs||[];
  if(!Array.isArray(lockedRefs)||new Set(lockedRefs).size!==lockedRefs.length)fail('lockedRefs 必须是无重复数组');
  for(const ref of new Set([...Object.keys(positions),...Object.keys(rotations),...Object.keys(componentLayers),...lockedRefs])) {
    if(known&&!known.has(ref))fail('初始化引用未知器件 '+ref);
    if(positions[ref]!=null && (!Array.isArray(positions[ref])||positions[ref].length!==2||!positions[ref].every(Number.isFinite)))fail('位置必须显式为两个有限 mil 坐标 '+ref);
    if(rotations[ref]!=null && !Number.isFinite(rotations[ref]))fail('旋转必须为有限角度 '+ref);
    if(componentLayers[ref]!=null&&! [1,2].includes(componentLayers[ref]))fail('器件装配面仅支持顶底面 '+ref);
    if(lockedRefs.includes(ref)&&!positions[ref])fail('机械固定件缺少明确坐标 '+ref);
  }
  let outline=null;
  if(pcb.outline!=null) {
    const parsed=parseSimpleOutline(pcb.outline);
    if(!Array.isArray(pcb.outline)||pcb.outline.some(value=>typeof value!=='number'&&value!=='L')||!parsed.ok)fail('初始化板框须为单一闭合简单直线多边形: '+(parsed.reason||'需要明确路径'));
    outline=pcb.outline;
  }
  return {schema:'pcb-interactive-initialization/v1',layers:[2,4].includes(requested)?requested:null,
    layerSource:[2,4].includes(requested)?'explicit-project':'native-default-unverified',
    outline,positions,rotations,componentLayers,lockedRefs,
    ...(boardThickness?{boardThickness:structuredClone(pcb.boardThickness)}:{}),
    ...(placementOnly?{placementOnly:structuredClone(pcb.placementOnly),taskId:placementOnly.taskId}:{}),
    ...(diagnosticThickness?{diagnosticThicknessRouting:structuredClone(pcb.diagnosticThicknessRouting),taskId:diagnosticThickness.taskId}:{}),
    ...(edgeMount.configured?{edgeMountPolicy:edgeMount,edgeClearanceMil:pcb.edgeClearanceMil??12}:{})};
}

export function resolveInitializationLayers(setup, circuit) {
  const project=circuit?.projectPlan, plan=project?.layerPlan, selected=plan?.selected;
  if(project?.ok!==true || !Array.isArray(project.errors) || project.errors.length
    || ![2,4].includes(selected) || circuit?.pcb?.layers!==selected)
    fail('缺少一致且有效的项目铜层规划，禁止沿用原生默认层数');
  if(setup.layers!=null && setup.layers!==selected)
    fail('项目铜层规划与显式初始化层数不符');
  return {...setup,layers:selected,layerSource:setup.layers==null?'project-layer-plan':setup.layerSource,
    layerPlan:structuredClone(plan)};
}

export function verifyInitialization(board, setup, { includeSeeds = true } = {}) {
  const checks=[], add=(rule,ok,detail)=>checks.push({rule,status:ok?'PASS':'FAIL',...detail});
  checks.push(...verifyBoardThickness(setup,board).checks);
  if(setup.layers!=null)add('DECLARED_COPPER_LAYERS',board.copperLayers===setup.layers,{expected:setup.layers,actual:board.copperLayers});
  if(setup.outline)add('DECLARED_OUTLINE',sameOutline(setup.outline,board.outline),{expected:setup.outline,actual:board.outline?.path});
  const refs=includeSeeds?Object.keys(setup.positions):setup.lockedRefs;
  for(const ref of refs) {
    const c=board.components.find(c=>c.ref===ref),p=setup.positions[ref];
    add('DECLARED_POSITION:'+ref,!!c&&Math.hypot(c.x-p[0],c.y-p[1])<=.11,{expected:p,actual:c&&[c.x,c.y]});
  }
  for(const [ref,rotation] of Object.entries(setup.rotations)) {
    const c=board.components.find(c=>c.ref===ref),delta=c?Math.abs(angle(c.rotationDeg-rotation+180)-180):Infinity;
    add('DECLARED_ROTATION:'+ref,delta<=.11,{expected:rotation,actual:c?.rotationDeg});
  }
  for(const [ref,layer] of Object.entries(setup.componentLayers)) {
    const c=board.components.find(c=>c.ref===ref);add('DECLARED_COMPONENT_LAYER:'+ref,c?.layerId===layer,{expected:layer,actual:c?.layerId});
  }
  for(const a of setup.edgeMountPolicy?.items||[]){
    const c=board.components.find(c=>c.ref===a.ref);
    if(!c){checks.push({rule:'EDGE_MOUNT_BINDING:'+a.ref,status:'NOT_VERIFIED',reason:'Named component unavailable'});continue;}
    const proof=checkEdgeMountAllowance({policy:setup.edgeMountPolicy,ref:a.ref,pose:{x:c.x,y:c.y,rotation:c.rotationDeg,layer:c.layerId},outline:board.outline,
      mechanical:c.nativeMechanicalGeometry,edgeClearanceMil:setup.edgeClearanceMil});
    checks.push(...proof.checks);
  }
  return diagnosticThicknessInitialization(setup,placementOnlyResult(setup,{ok:checks.every(c=>c.status==='PASS'),checks,
    scope:'Declared layers, board outline, component positions/rotation/face; no routing or mechanical 3D claim'},board,{taskId:setup.taskId}),board,{taskId:setup.taskId});
}
