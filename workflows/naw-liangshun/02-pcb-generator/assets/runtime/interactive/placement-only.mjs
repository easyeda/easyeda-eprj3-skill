/** A user-bound placement scope defers thickness evidence without changing its result. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError, sha256, stableStringify} from './protocol.mjs';
import {boardThicknessDeclaration} from '../workflow/lib/board-thickness.mjs';

const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const fail=message=>{throw new ProtocolError('CONSTRAINT_VIOLATION','placementOnly: '+message);};
const need=(condition,message)=>{if(!condition)fail(message);};
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const STATUS='PLACEMENT_ONLY_NOT_VERIFIED';

export function placementOnlyDeclaration(pcb={}, {taskId}={}) {
  need(object(pcb),'PCB constraints must be an object');
  if(!Object.hasOwn(pcb,'placementOnly'))return null;
  const input=pcb.placementOnly;
  need(object(input)&&Object.keys(input).sort().join(',')==='authorizationFile,authorizationSha256',
    'requires only authorizationFile and authorizationSha256');
  need(text(input.authorizationFile)&&path.isAbsolute(input.authorizationFile),'authorizationFile must be an absolute path');
  need(typeof input.authorizationSha256==='string'&&/^[a-f0-9]{64}$/i.test(input.authorizationSha256),
    'authorizationSha256 must be a SHA-256 digest');
  let bytes,authorization;
  try {bytes=fs.readFileSync(input.authorizationFile);}
  catch(error){fail('authorization file cannot be read: '+String(error.message||error));}
  need(sha256(bytes)===input.authorizationSha256.toLowerCase(),'authorization file hash changed');
  try {authorization=JSON.parse(bytes.toString('utf8'));}
  catch {fail('authorization file is not valid JSON');}
  need(object(authorization)&&authorization.schema==='pcb-placement-only-authorization/v1','authorization schema is unsupported');
  need(text(authorization.taskId),'authorization requires a taskId');
  if(taskId!==undefined)need(text(taskId)&&authorization.taskId===taskId,'authorization taskId does not match the current task');
  need(text(authorization.source),'authorization requires the current user instruction source');
  need(authorization.scope==='placement-only','authorization scope must be placement-only');
  need(same(authorization.deferredRules,['BOARD_THICKNESS']),'only BOARD_THICKNESS may be deferred');
  let thickness;
  try {thickness=boardThicknessDeclaration(pcb);}
  catch(error){fail(String(error.message||error));}
  need(thickness!==null,'the original boardThickness hard requirement must be retained');
  need(same(authorization.boardThickness,pcb.boardThickness),'authorization must bind the exact original boardThickness requirement');
  return {schema:'pcb-placement-only-binding/v1',authorizationFile:input.authorizationFile,
    authorizationSha256:input.authorizationSha256.toLowerCase(),taskId:authorization.taskId,
    source:authorization.source,scope:'placement-only',deferredRules:['BOARD_THICKNESS'],
    boardThickness:structuredClone(pcb.boardThickness)};
}

export function placementOnlyResult(pcb,result,board,{taskId}={}) {
  const declaration=placementOnlyDeclaration(pcb,{taskId});
  if(!declaration)return result;
  const checks=Array.isArray(result?.checks)?result.checks:[];
  const scopeChecks=[];
  const gate=(rule,ok,reason)=>{if(!ok)scopeChecks.push({rule,status:'FAIL',reason});};
  gate('PLACEMENT_ONLY_READ_INTEGRITY',board?.readIntegrity?.complete===true,'A complete current board readback is required');
  gate('PLACEMENT_ONLY_COMPONENTS',Array.isArray(board?.components)&&board.components.length>0,
    'A nonempty current component inventory is required');
  const layers=board?.copperLayers;
  const supported=Array.isArray(layers)
    ?same([...layers].sort((a,b)=>a-b),[1,2])||same([...layers].sort((a,b)=>a-b),[1,2,15,16])
    :[2,4].includes(layers);
  gate('PLACEMENT_ONLY_COPPER_LAYERS',supported,'Actual supported two- or four-layer copper identities are required');
  for(const key of ['lines','vias','pours','solidFills'])
    gate('PLACEMENT_ONLY_NO_'+key.toUpperCase(),Array.isArray(board?.[key])&&board[key].length===0,
      'Placement-only scope requires an explicitly empty '+key+' inventory');
  const failed=checks.filter(check=>check?.status!=='PASS');
  const strictOk=result?.ok===true&&failed.length===0&&scopeChecks.length===0;
  const thicknessChecks=checks.filter(check=>check?.rule==='BOARD_THICKNESS');
  const deferred=scopeChecks.length===0&&result?.ok===false&&thicknessChecks.length>0
    &&failed.length>0&&failed.every(check=>check?.rule==='BOARD_THICKNESS'
      &&['FAIL','NOT_VERIFIED'].includes(check.status));
  return {...result,ok:strictOk||deferred,strictOk,scopeStatus:STATUS,placementOnly:declaration,
    checks:scopeChecks.length?[...checks,...scopeChecks]:checks,
    deferredChecks:deferred?structuredClone(failed):[]};
}
