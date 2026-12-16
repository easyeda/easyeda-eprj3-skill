/** Offline uniform label lanes using complete source-bound native text boxes. */
import {attributeSha256} from './designator.mjs';
import {sha256,stableStringify} from './protocol.mjs';
import {apiPlacementNode,geometryBox,boxInside,validBox,aabbDistance,sameComponentAngle} from '../workflow/lib/placement-geometry.mjs';

const need=(ok,message)=>{if(!ok)throw Error(message);};
const finite=values=>values.every(Number.isFinite);
const near=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=.000051;
const visible=r=>r.type==='ATTR'&&[3,4].includes(r.body.layerId)&&(r.body.keyVisible||r.body.valueVisible);
const translate=(box,x,y)=>({x0:box.x0+x,x1:box.x1+x,y0:box.y0+y,y1:box.y1+y});
const centre=(box,axis)=>(box[axis+'0']+box[axis+'1'])/2;
const overlap=(a,b)=>Math.min(a.x1,b.x1)>Math.max(a.x0,b.x0)+1e-7&&Math.min(a.y1,b.y1)>Math.max(a.y0,b.y0)+1e-7;
const union=boxes=>({x0:Math.min(...boxes.map(b=>b.x0)),x1:Math.max(...boxes.map(b=>b.x1)),y0:Math.min(...boxes.map(b=>b.y0)),y1:Math.max(...boxes.map(b=>b.y1))});
const pendingGraphics={rule:'SILKSCREEN_COMPLETE_GRAPHICS',status:'NOT_VERIFIED',reason:'Measured visible ATTR boxes and conservative native component envelopes only; complete graphics, mask openings and manufacturing acceptance remain separate'};

function bindInputs(board,group,evidence,source,poses){
  need(group&&Array.isArray(group.refs)&&group.refs.length>=2&&group.refs.length<=8&&new Set(group.refs).size===group.refs.length&&['x','y'].includes(group.axis),'Lane requires 2..8 unique refs and an x/y row axis');
  const components=board.components||[],byId=new Map(components.map(c=>[c.componentId,c])),byRef=new Map(components.map(c=>[c.ref,c]));
  need(byId.size===components.length&&byRef.size===components.length,'Component identities are ambiguous');
  need(group.refs.every(ref=>byRef.has(ref)),'Lane contains an unknown component');
  need(poses&&typeof poses==='object'&&!Array.isArray(poses)&&Object.keys(poses).every(ref=>group.refs.includes(ref)),'Projected poses must belong to this lane only');
  const {sha256:hash,...body}=evidence||{};
  need(body.schema==='pcb-designator-bounds/v1'&&hash===sha256(stableStringify(body))&&Array.isArray(body.items),'Measured text bounds are unavailable or their hash differs');
  const docs=source?.docs?.filter(doc=>doc.docType==='PCB');
  need(source?.ok===true&&!source.invalid?.length&&docs?.length===1,'Complete parsed native source is required to verify text inventory');
  const doc=docs[0],records=doc.recs.filter(r=>r.type==='COMPONENT'),attrs=doc.recs.filter(visible);
  need(doc.meta.uuid===body.pcbUuid&&typeof body.pcbUuid==='string'&&!!body.pcbUuid,'Text bounds belong to a different PCB');
  need(records.length===components.length&&new Set(records.map(r=>r.id)).size===records.length,'Native component inventory differs');
  for(const r of records){const c=byId.get(r.id),p=r.body;
    need(c&&c.ref===p.attrs?.Designator&&near(c.x,p.x)&&near(c.y,p.y)&&Number.isFinite(p.angle)&&[1,2].includes(p.layerId)&&sameComponentAngle(c.rotationDeg??0,p.angle,.000051)&&(c.layerId??1)===p.layerId,'Native component identity or observed pose is stale');
  }
  need(attrs.length===body.items.length&&new Set(attrs.map(r=>r.id)).size===attrs.length&&new Set(body.items.map(i=>i.id)).size===body.items.length,'Measured visible text inventory is incomplete or ambiguous');
  const items=body.items.map(item=>{
    const matches=attrs.filter(r=>r.id===item.id),r=matches[0],c=byId.get(item.parentId);
    need(matches.length===1&&c&&item.ref===c.ref&&r.body.parentId===c.componentId&&item.attribute?.parentId===c.componentId
      &&near(item.componentX,c.x)&&near(item.componentY,c.y)&&stableStringify(r.body)===stableStringify(item.attribute)
      &&item.attributeSha256===attributeSha256(r)&&validBox(item.box)&&finite([item.attribute.x,item.attribute.y]),'Native text identity, source record, parent pose or measured box is stale');
    return structuredClone(item);
  });
  const selected=group.refs.map(ref=>{const c=byRef.get(ref),matches=items.filter(i=>i.parentId===c.componentId&&i.attribute.key==='Designator'),item=matches[0];
    const native=doc.recs.filter(r=>r.type==='ATTR'&&r.body.parentId===c.componentId&&r.body.key==='Designator');
    need(matches.length===1&&native.length===1&&native[0].id===item.id&&String(item.attribute.value)===ref&&item.attribute.locked===false&&!c.locked&&!records.find(r=>r.id===c.componentId).body.locked,'Lane needs one visible unlocked Designator per component');
    return item;
  });
  need(new Set(selected.map(i=>i.attribute.layerId)).size===1,'A label lane cannot mix silk faces');
  const nodes=new Map(components.map(c=>{const n=apiPlacementNode(c),p=poses[c.ref];
    if(Object.hasOwn(poses,c.ref))need(p&&typeof p==='object'&&!Array.isArray(p)&&finite([p.x,p.y,p.rotation])&&[1,2].includes(p.layer)&&p.layer===n.layer,'Projected poses require finite x/y/rotation and the unchanged component face');
    const final=p?{...n,...p,box:geometryBox(n.geometry,p)}:n;need(validBox(final.box),'Lane needs measured envelopes for every component');return [c.ref,final];
  }));
  const projected=items.map(item=>{const c=byId.get(item.parentId),p=nodes.get(c.ref),dx=p.x-c.x,dy=p.y-c.y;
    return {...item,attribute:{...item.attribute,x:item.attribute.x+dx,y:item.attribute.y+dy},box:translate(item.box,dx,dy)};
  });
  return {byRef,nodes,items,projected,selected,sourceSha256:sha256(stableStringify({pcbUuid:body.pcbUuid,components:records,attributes:attrs})),evidenceSha256:hash};
}

/** Final-state alternatives only; each later native action still needs fresh guards. */
export function previewDesignatorLanes(board,group,evidence,{source,poses={},gapMil=6,clearanceMil=2}={}){
  try{
    need(Number.isFinite(gapMil)&&gapMil>=2&&Number.isFinite(clearanceMil)&&clearanceMil>=2,'Lane gaps cannot reduce the existing 2mil text clearance');
    const bound=bindInputs(board,group,evidence,source,poses),{nodes,projected,selected}=bound,refs=new Set(group.refs),ids=new Set(selected.map(i=>i.id));
    const axis=group.axis,cross=axis==='x'?'y':'x',bounds=union(group.refs.map(ref=>nodes.get(ref).box)),candidates=[],rejected=[];
    for(const direction of [-1,1]){
      const side=cross==='x'?(direction<0?'left':'right'):(direction<0?'negative-y':'positive-y');
      const attrs=projected.map(item=>{if(!ids.has(item.id))return item;const box=nodes.get(item.ref).box;
        const parallel=centre(box,axis)-centre(item.box,axis),perpendicular=direction<0?bounds[cross+'0']-gapMil-item.box[cross+'1']:bounds[cross+'1']+gapMil-item.box[cross+'0'];
        const dx=axis==='x'?parallel:perpendicular,dy=axis==='y'?parallel:perpendicular;
        return {...item,attribute:{...item.attribute,x:item.attribute.x+dx,y:item.attribute.y+dy},box:translate(item.box,dx,dy)};
      });
      const failures=[];
      const add=(rule,detail)=>{failures.push({rule,...detail});};
      for(let i=0;i<attrs.length;i++){const a=attrs[i],moved=refs.has(a.ref);
        if(moved&&!boxInside(board.outline,a.box,0))add('DESIGNATOR_BOARD_EDGE',{attributeId:a.id});
        for(let j=i+1;j<attrs.length;j++){const b=attrs[j];if(a.attribute.layerId!==b.attribute.layerId||!moved&&!refs.has(b.ref))continue;
          const distance=aabbDistance(a.box,b.box);if(overlap(a.box,b.box)||distance<clearanceMil-1e-7)add('DESIGNATOR_TEXT_CLEARANCE',{attributeIds:[a.id,b.id],gapMil:distance});
        }
        for(const obstacle of nodes.values()){if(!moved&&!refs.has(obstacle.ref)||!obstacle.through&&obstacle.layer!==(a.attribute.layerId===3?1:2))continue;
          const distance=aabbDistance(a.box,obstacle.box);if(overlap(a.box,obstacle.box)||distance<clearanceMil-1e-7)add('DESIGNATOR_COMPONENT_CLEARANCE',{attributeId:a.id,ref:obstacle.ref,gapMil:distance});
        }
      }
      if(failures.length){rejected.push({side,failedCount:failures.length,failedSample:failures.slice(0,8)});continue;}
      const placements=selected.map(old=>{const item=attrs.find(i=>i.id===old.id),c=bound.byRef.get(old.ref),p=nodes.get(old.ref);
        return {target:{ref:c.ref,componentId:c.componentId},parameters:{x:p.x,y:p.y,rotationDeg:p.rotation,layerId:p.layer,unit:'mil',
          designator:{attributeId:old.id,expectedAttributeSha256:old.attributeSha256,x:item.attribute.x,y:item.attribute.y,unit:'mil'}},box:item.box};
      });
      const displacementMil=placements.reduce((sum,p)=>{const old=selected.find(i=>i.id===p.parameters.designator.attributeId),d=p.parameters.designator;return sum+Math.hypot(d.x-old.attribute.x,d.y-old.attribute.y);},0);
      const planHash=sha256(stableStringify({sourceSha256:bound.sourceSha256,evidenceSha256:bound.evidenceSha256,group,placements}));
      candidates.push({side,axis,coordinateDirection:cross+(direction<0?'-':'+'),baseline:direction<0?'max':'min',gapMil,clearanceMil,hardStatus:'PASS',displacementMil,placements,planHash});
    }
    candidates.sort((a,b)=>a.displacementMil-b.displacementMil||a.side.localeCompare(b.side));
    return {ok:true,status:candidates.length?'OFFLINE_PREVIEW_ONLY':'NOT_VERIFIED',sourceSha256:bound.sourceSha256,evidenceSha256:bound.evidenceSha256,candidates,rejected,pending:[pendingGraphics],
      scope:'Uniform group-side final text boxes only. Preserve existing text style and angle; revalidate serial order, current source hashes and native readback before each action.'};
  }catch(error){return {ok:false,status:'NOT_VERIFIED',candidates:[],rejected:[],pending:[{rule:'DESIGNATOR_LANE_EVIDENCE',status:'NOT_VERIFIED',reason:error.message},pendingGraphics]};}
}
