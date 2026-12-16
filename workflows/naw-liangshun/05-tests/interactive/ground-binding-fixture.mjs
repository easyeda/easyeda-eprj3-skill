import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {groundPlannerGeometry} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';

/** Explicit primitive fixture for the native-bound reservation planner. No EDA calls. */
export function groundBindingFixture(board,constraints){
  const pcb=constraints.pcb||constraints,raw=groundPlannerGeometry({...board,lines:[],vias:[]},constraints,pcb.groundPour.net);
  const byNet=new Map();
  for(const p of raw.pads)if(p.net){if(!byNet.has(p.net))byNet.set(p.net,[]);byNet.get(p.net).push(p.ref+'.'+p.num);}
  const circuit={components:board.components.map(c=>({ref:c.ref})),
    nets:[...byNet].map(([name,pins])=>({name,pins})),pcb};
  // Supply explicit source documents instead of treating API hole arrays as mil.
  const components=board.components.map((c,index)=>({type:'COMPONENT',id:c.componentId||'fixture-'+index,
    body:{attrs:{Designator:c.ref,Footprint:'fixture-footprint-'+index},x:c.x,y:c.y,angle:c.rotationDeg||0,layerId:c.layerId??1}}));
  raw.docs=[{docType:'PCB',recs:components},...components.map((record,index)=>({docType:'FOOTPRINT',meta:{uuid:'fixture-footprint-'+index},
    recs:board.components[index].pads.map((pad,padIndex)=>{
      const id=pad.nativeMechanical?.fields?.primitiveId,componentId=String(record.id);
      if(pad.through&&(!id||!id.startsWith(componentId)))throw Error('Through-pad fixture must use source component + pad identity');
      const angle=-(record.body.angle||0)*Math.PI/180,dx=pad.x-record.body.x,dy=pad.y-record.body.y;
      return {type:'PAD',id:id?.startsWith(componentId)?id.slice(componentId.length):'pad-'+padIndex,
        body:{num:String(pad.padNumber),centerX:dx*Math.cos(angle)-dy*Math.sin(angle),
          centerY:(dx*Math.sin(angle)+dy*Math.cos(angle))*(record.body.layerId===2?-1:1),
          padAngle:0,relativeAngle:0,padOffsetX:0,padOffsetY:0,layerId:pad.layerId,plated:true,
          defaultPad:{padType:'RECT',width:pad.w||pad.hw*2,height:pad.h||pad.hh*2},
          hole:pad.through?{holeType:'ROUND',width:12,height:12}:null}};
    })}))];
  return {raw,circuit,rules:bindFanoutRules(board,buildRules(constraints),raw,circuit)};
}
