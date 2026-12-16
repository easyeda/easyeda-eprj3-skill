/** Refresh only obstructed, unwritten reservations; keep physical copper and valid reservations. */
import {ProtocolError,stableStringify} from './protocol.mjs';
import {planGroundAccess,groundAccessSignature,verifyGroundAccess} from '../scripts/pcb-ground-access.mjs';

const fail=message=>{throw new ProtocolError('CONSTRAINT_VIOLATION','ground reservation refresh: '+message);};
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const allowed=new Set(['GROUND_VIA_LANDING_BLOCKED','GROUND_CORRIDOR_BLOCKED']);
const uniqueVias=access=>access.reduce((vias,a)=>{
  if(!vias.some(v=>Math.hypot(v.x-a.via.x,v.y-a.via.y)<.02))vias.push(a.via);
  return vias;
},[]);

export function refreshGroundReservations(original,args,scope){
  if(!scope||typeof scope!=='object'||Array.isArray(scope)
    ||!same(Object.keys(scope).sort(),['originalSignature','padKeys'])
    ||scope.originalSignature!==original.signature||original.signature!==groundAccessSignature(original))fail('original signature or explicit scope differs');
  const keys=scope.padKeys;
  if(!Array.isArray(keys)||!keys.length||keys.length>128||new Set(keys).size!==keys.length
    ||keys.some(k=>typeof k!=='string'||!original.access.some(a=>a.pad===k)))fail('requires unique current physical padKeys');
  const baseline=verifyGroundAccess(original,{lines:[],vias:original.vias},args);
  if(!baseline.ok)fail('original reservations fail without current copper: '+stableStringify(baseline.violations));
  const proof=verifyGroundAccess(original,{lines:args.lines,vias:[...args.vias,...original.vias]},args);
  if(proof.ok||proof.violations.some(v=>!allowed.has(v.reason)||!v.pad))fail('only current copper obstructions may be refreshed');
  const blocked=[...new Set(proof.violations.map(v=>v.pad))].sort();
  if(!same([...keys].sort(),blocked))fail('padKeys must exactly cover current obstructed reservations');
  const selected=new Set(keys),kept=original.access.filter(a=>!selected.has(a.pad));
  const replacement=planGroundAccess(args,{lines:args.lines,vias:[...args.vias,...uniqueVias(kept)],
    reservations:kept.flatMap(a=>a.parts),padKeys:[...keys].sort()});
  if(!replacement.enabled||replacement.unplanned.length||replacement.access.length!==keys.length)
    fail('no complete legal replacement: '+stableStringify(replacement.unplanned));
  const access=original.access.map(a=>selected.has(a.pad)?replacement.access.find(q=>q.pad===a.pad):a);
  const plan={...original,access,lines:access.flatMap(a=>a.parts),vias:uniqueVias(access),unplanned:[],status:'RESERVED_NOT_CONNECTED'};
  plan.signature=groundAccessSignature(plan);
  const verified=verifyGroundAccess(plan,{lines:args.lines,vias:[...args.vias,...plan.vias]},args);
  if(!verified.ok)fail('combined reservation proof failed: '+stableStringify(verified.violations));
  if(kept.some(a=>!same(a,plan.access.find(q=>q.pad===a.pad))))fail('unselected reservation changed');
  return {plan,scope:{originalSignature:original.signature,padKeys:[...keys].sort(),signature:plan.signature}};
}
