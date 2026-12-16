/** Immutable archived layout plus source contract; never use an editable working PCB as a regression oracle. */
import fs from 'node:fs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
export function realFanoutFixture(){
  const file='output/history/interactive-stm32f407-layout-20261028c/layout-1793177172723-c9d98ca2/pcb/PCB1.epcb2';
  const raw=nativePcbGeometry(file),constraints=JSON.parse(fs.readFileSync('tasks/agent/interactive-stm32f407-layout-20261028c-constraints.json','utf8'));
  const source=JSON.parse(fs.readFileSync('runtime/interactive/interactive-stm32f407-route-20261030f/evidence/source-contract.json','utf8'));
  const circuit={...source,pcb:constraints.pcb||constraints};
  const comps=raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT');
  const board={project:{pcbUuid:raw.docs.find(d=>d.docType==='PCB').meta.uuid},copperLayers:raw.copperLayers.length,
    outline:nativeCopperOutline(raw),lines:raw.lines.map(l=>({...l,layerId:l.layer,widthMil:l.w})),
    vias:raw.vias.map(v=>({...v,diameterMil:v.diameter,holeMil:v.holeDiameter})),pours:[],solidFills:[],readIntegrity:{complete:true},
    components:comps.map(c=>({componentId:c.id,ref:c.body.attrs.Designator,x:c.body.x,y:c.body.y,rotationDeg:c.body.angle||0,layerId:c.body.layerId,
      pads:raw.pads.filter(p=>p.ref===c.body.attrs.Designator).map(p=>{
        const cs=Math.abs(Math.cos(p.ang*Math.PI/180)),sn=Math.abs(Math.sin(p.ang*Math.PI/180));
        return {padNumber:String(p.num),net:p.net,x:p.rx??p.x,y:p.ry??p.y,layerId:p.layer,through:p.through,w:p.hw*2,h:p.hh*2,
          hw:cs*p.hw+sn*p.hh,hh:sn*p.hw+cs*p.hh,rotationDeg:p.ang,...(p.polygonPoints?{polygonPoints:p.polygonPoints}:{} )};
      })}))};
  return {file,raw,board,circuit,rules:buildRules(constraints)};
}
