/** Routing reservations for placement. These shapes are NOT actual PCB copper. */
import { bindRequiredNetRoles, buildRequiredPcbPolicy } from './pcb-required-quality.mjs';
import { planPowerEscapes } from './pcb-power-escape.mjs';
import { planSignalEscapes } from './pcb-signal-escape.mjs';
import {planGroundAccess} from './pcb-ground-access.mjs';
import { copperChangeFits, copperViaFits } from './p2-pcbmaze.mjs';
import {nativeFootprintBoundaries} from './pcb-footprint-boundary.mjs';
import {requiredFanoutParts} from './pcb-outward-fanout.mjs';

export function planPlacementEscapes(data, circuit, { includeRefs } = {}) {
  const bound = bindRequiredNetRoles(data, circuit, buildRequiredPcbPolicy(circuit));
  if (!bound.ok || !bound.contract.ok) return { ok: false, lines: [], vias: [], reason: 'NET_ROLE_BINDING', errors: [...bound.errors, ...bound.contract.errors] };
  const selected = includeRefs ? new Set(includeRefs) : null;
  const pads = data.pads.filter(p => !selected || selected.has(p.ref)).map(p => ({ ...p, x: p.rx ?? p.x, y: p.ry ?? p.y }));
  const allByNet = new Map();
  for (const p of data.pads) if (p.net) { if (!allByNet.has(p.net)) allByNet.set(p.net, []); allByNet.get(p.net).push(p.k); }
  const grounds = bound.contract.ground.mode === 'pour-only' ? bound.contract.ground.nets : [];
  const nets = [...allByNet].map(([name,pins]) => ({ name, pins: grounds.includes(name) ? [] : pins }));
  const numbers = circuit.pcb.outline.filter(v => typeof v === 'number'), xs=numbers.filter((_,i)=>i%2===0),ys=numbers.filter((_,i)=>i%2===1);
  const outlineSegs=[];for(let i=0;i+3<numbers.length;i+=2)outlineSegs.push({x1:numbers[i],y1:numbers[i+1],x2:numbers[i+2],y2:numbers[i+3]});
  const neckExceptions = Object.fromEntries(bound.contract.powerNets.map(n => [n.name,(n.neckExceptions||[]).filter(e => pads.some(p=>p.k===e.pad || p.ref+'.'+p.num===e.pad))]).filter(([,es])=>es.length));
  const pour=circuit.pcb.groundPour,groundAccess=circuit.pcb.groundAccess??(pour?{
    widthMil:pour.accessWidthMil,minExtensionMil:pour.minExtensionMil,maxExtensionMil:pour.maxExtensionMil,stepMil:pour.stepMil,...(pour.inPadVias?{inPadVias:pour.inPadVias}:{})}:false);
  const args={pads,nets,netWidths:bound.contract.routeWidths,neckExceptions,outlineSegs,
    ...(data.docs?{footprintBoundaries:nativeFootprintBoundaries(data)}:{}),
    bounds:{minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)},
    groundNet:grounds[0],groundLayer:15,copperLayers:Number(circuit.pcb.layers)||2,gridMil:circuit.pcb.routeGridMil??1,
    signalFanout:circuit.pcb.signalFanout,groundAccess,
    groundViaDiameterMil:circuit.pcb.groundPour?.viaDiameterMil,groundViaHoleMil:circuit.pcb.groundPour?.viaHoleMil,
    fanoutPartial:!!includeRefs};
  try {
    const power=planPowerEscapes(args),signal=planSignalEscapes(args,power);
    const preferredSet=new Set(signal.fanout?.stems?.filter(s=>s.kind==='SIGNAL_STEM').flatMap(s=>s.parts)??[]);
    const requiredLines=signal.fanout?.enabled?[...signal.lines.filter(l=>!preferredSet.has(l)),...signal.fanout.stems.filter(s=>s.kind==='SIGNAL_STEM').flatMap(s=>requiredFanoutParts(signal.fanout,s))]:signal.lines;
    const ground=planGroundAccess(args,{lines:[...power.lines,...requiredLines],vias:[...power.vias,...signal.vias],reservations:signal.reservations});
    return {ok:(!signal.fanout?.enabled||!signal.fanout.unplanned.length)&&!ground.unplanned.length,lines:[...power.lines,...requiredLines,...signal.reservations,...ground.lines],vias:[...power.vias,...signal.vias,...ground.vias],
      report:{status:'RESERVATIONS_ONLY_NOT_ROUTED',powerEscapes:power.escapes,signalEscapes:signal.escapes,unplanned:signal.unplanned,outwardFanout:signal.fanout,groundAccess:ground,
        noPowerVia:power.escapes.filter(e=>!e.via).map(e=>e.pad),noSignalVia:signal.escapes.filter(e=>e.kind==='SIGNAL_STEM'&&!e.via).map(e=>e.pad),
        groundReservationCount:signal.escapes.filter(e=>e.kind==='POUR_CORRIDOR_RESERVATION').length,
        scope:'Only pad exits and through-via landings reserved; global routability, ground pour and decoupling loops require later evidence'}};
  } catch(e) { return {ok:false,lines:[],vias:[],reason:'ESCAPE_PLANNING_FAILED',error:e.message}; }
}

export function placementPreservesEscapes(pads, reservation) {
  const context={pads,vias:[],lines:[],outlineSegs:[]};
  return reservation.lines.every(l=>copperChangeFits([l],[],context)) && reservation.vias.every(v=>copperViaFits(v,context));
}
