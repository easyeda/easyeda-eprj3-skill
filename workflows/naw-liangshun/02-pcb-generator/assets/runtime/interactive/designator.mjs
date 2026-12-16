/** Exact native text bounds for a position-only Designator exception. */
import path from 'node:path';
import {invokeFileArgs} from '../workflow/lib/lceda.mjs';
import {evidencePath,writeJson} from './task.mjs';
import {requireWriterSession} from './session.mjs';
import {ProtocolError,sha256,stableStringify,validateDesignatorParameters} from './protocol.mjs';
import {apiPlacementNode,geometryBox,boxInside,validBox} from '../workflow/lib/placement-geometry.mjs';

const CODE=path.join(import.meta.dirname,'code','agent-text-bounds.js');
const fail=message=>{throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
export const attributeSha256=record=>sha256(stableStringify({type:'ATTR',id:record.id,body:record.body}));
export function invalidateDesignatorReview(state,request){
  if(!request.parameters?.designator||!state.workflow?.currentReview)return state;
  return {...state,workflow:{...state.workflow,stage:'LAYOUT',routingApproval:null,currentReview:null,
    lastInvalidatedReview:state.workflow.currentReview.reviewId}};
}
const visible=record=>record.type==='ATTR'&&[3,4].includes(record.body.layerId)&&(record.body.keyVisible||record.body.valueVisible);
const attrItems=raw=>{
  const docs=raw?.docs?.filter(d=>d.docType==='PCB');
  if(raw?.ok!==true||raw.invalid?.length||docs?.length!==1)fail('Text bounds require one completely parsed PCB source');
  const doc=docs[0],components=doc.recs.filter(r=>r.type==='COMPONENT'),byId=new Map(components.map(c=>[c.id,c]));
  const items=doc.recs.filter(visible).map(record=>{const parent=byId.get(record.body.parentId);
    if(!parent)fail('Visible ATTR has no current parent component');
    return {id:record.id,ref:parent.body.attrs?.Designator,parentId:parent.id,componentX:parent.body.x,componentY:parent.body.y,attribute:structuredClone(record.body),attributeSha256:attributeSha256(record)};});
  if(new Set(items.map(x=>x.id)).size!==items.length)fail('Visible ATTR identities are ambiguous');
  return {pcbUuid:doc.meta.uuid,items};
};

/** Hash the complete semantic record, including position, style and identity. */
export function resolveDesignator(raw,target,parameters){
  validateDesignatorParameters(parameters);
  const docs=raw?.docs?.filter(d=>d.docType==='PCB');
  if(raw?.ok!==true||raw.invalid?.length||docs?.length!==1)fail('Designator requires one complete PCB source');
  const matches=docs[0].recs.filter(r=>r.type==='ATTR'&&r.body.parentId===target.componentId&&r.body.key==='Designator');
  const record=matches[0];
  if(matches.length!==1||record.id!==parameters.attributeId||String(record.body.value)!==target.ref
    ||!visible(record)||record.body.locked!==false||![record.body.x,record.body.y].every(Number.isFinite)
    ||attributeSha256(record)!==parameters.expectedAttributeSha256)fail('Designator identity, visibility, lock, or complete ATTR SHA256 is stale');
  return {id:record.id,body:structuredClone(record.body),sha256:attributeSha256(record)};
}

export function designatorSourceUnchanged(binding,raw){
  const docs=raw?.docs?.filter(d=>d.docType==='PCB');
  if(docs?.length!==1||docs[0].meta.uuid!==binding?.docUuid)return false;
  const prior=binding.records.filter(r=>r.docUuid===binding.docUuid&&r.type==='ATTR').map(r=>({id:r.id,body:r.body}));
  const actual=docs[0].recs.filter(r=>r.type==='ATTR').map(r=>({id:r.id,body:r.body}));
  const sorted=xs=>xs.sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  return stableStringify(sorted(prior))===stableStringify(sorted(actual));
}

/** Native BBoxes are cached only while the complete source ATTR record matches. */
export async function readDesignatorBounds(taskId,raw,{forceIds=[]}={}){
  const expected=attrItems(raw),session=await requireWriterSession(taskId);
  if(!session.ok)fail('Text bounds require a ready writer session');
  const file=evidencePath(taskId,'designator-bounds-args.json');
  writeJson(file,{...expected,forceIds});
  const result=await invokeFileArgs(session.sessionId,CODE,{argsFile:file,timeoutMs:180000,label:'interactive/text-bounds'});
  if(!result.ok||result.value?.ok!==true)fail('Native text bounds unavailable: '+JSON.stringify(result.error||result.value));
  const got=result.value;
  if(got.pcbUuid!==expected.pcbUuid||got.items?.length!==expected.items.length)fail('Native text bounds collection is incomplete');
  const items=expected.items.map(item=>{const matches=got.items.filter(x=>x.id===item.id),actual=matches[0];
    if(matches.length!==1||stableStringify(actual.attribute)!==stableStringify(item.attribute)||!validBox(actual.box))fail('Native text bounds identity or complete ATTR differs from bound source');
    return {...item,box:actual.box};});
  const body={schema:'pcb-designator-bounds/v1',pcbUuid:expected.pcbUuid,items};
  return {...body,sha256:sha256(stableStringify(body))};
}

const translated=(box,dx,dy)=>({x0:box.x0+dx,x1:box.x1+dx,y0:box.y0+dy,y1:box.y1+dy});
const distance=(a,b)=>Math.hypot(Math.max(a.x0-b.x1,b.x0-a.x1,0),Math.max(a.y0-b.y1,b.y0-a.y1,0));
const overlap=(a,b)=>Math.min(a.x1,b.x1)>Math.max(a.x0,b.x0)+1e-7&&Math.min(a.y1,b.y1)>Math.max(a.y0,b.y0)+1e-7;
const sameBox=(a,b)=>['x0','x1','y0','y1'].every(k=>Math.abs(a[k]-b[k])<=.02);

/** AABB checks are conservative; unsupported graphic types stay explicit. */
export function checkDesignatorPlacement(board,request,evidence){
  const target=board.components.find(c=>c.componentId===request.target.componentId||c.ref===request.target.ref);
  if(!target)fail('Designator component is unavailable');
  const p=request.parameters,d=p.designator;
  if(!d)return {ok:true,checks:[],pending:[]};
  const {sha256:hash,...body}=evidence||{};
  if(hash!==sha256(stableStringify(body))||body.schema!=='pcb-designator-bounds/v1')fail('Text bounds evidence hash differs');
  const attrs=evidence.items.map(item=>{if(item.parentId!==target.componentId)return item;
    const own=item.id===d.attributeId,dx=own?d.x-item.attribute.x:p.x-target.x,dy=own?d.y-item.attribute.y:p.y-target.y;
    return {...item,box:translated(item.box,dx,dy)};});
  const designator=evidence.items.filter(x=>x.id===d.attributeId);
  if(designator.length!==1||designator[0].attributeSha256!==d.expectedAttributeSha256)fail('Requested Designator differs from native bounds evidence');
  const pose={x:p.x,y:p.y,rotation:p.rotationDeg??target.rotationDeg,layer:p.layerId??target.layerId};
  if(pose.layer!==target.layerId)fail('Explicit Designator movement does not yet support changing component face');
  const boxes=board.components.map(c=>{const node=apiPlacementNode(c),isTarget=c.componentId===target.componentId;
    return {id:c.componentId,ref:c.ref,layer:c.layerId,through:node.through,box:isTarget?geometryBox(node.geometry,pose):node.box};});
  const checks=[],add=(rule,ok,detail)=>checks.push({rule,status:ok?'PASS':'FAIL',...detail});
  for(const a of attrs){
    const moved=a.parentId===target.componentId;
    if(moved)add('DESIGNATOR_BOARD_EDGE',boxInside(board.outline,a.box,0),{attributeId:a.id});
    for(const b of attrs){if(a.id>=b.id||a.attribute.layerId!==b.attribute.layerId||!moved&&b.parentId!==target.componentId)continue;
      add('DESIGNATOR_TEXT_CLEARANCE',!overlap(a.box,b.box)&&distance(a.box,b.box)>=2-1e-7,{attributeIds:[a.id,b.id],gapMil:distance(a.box,b.box),requiredMil:2});}
    for(const obstacle of boxes){if(!moved&&obstacle.id!==target.componentId||!obstacle.through&&obstacle.layer!==(a.attribute.layerId===3?1:2))continue;
      add('DESIGNATOR_COMPONENT_CLEARANCE',validBox(obstacle.box)&&!overlap(a.box,obstacle.box)&&distance(a.box,obstacle.box)>=2-1e-7,
        {attributeId:a.id,ref:obstacle.ref,gapMil:distance(a.box,obstacle.box),requiredMil:2});}
  }
  return {ok:checks.every(c=>c.status==='PASS'),checks,pending:[{rule:'SILKSCREEN_COMPLETE_GRAPHICS',status:'NOT_VERIFIED',
    reason:'Visible ATTR AABBs and native component envelopes checked conservatively; FILL glyphs, complete mask openings and manufacturing acceptance remain separate'}],projected:attrs};
}

export function verifyDesignatorBounds(before,after,request,{sourceSerializationChanges=[]}={}){
  try{
    const p=request.parameters,d=p.designator;
    if(!d)return {ok:true};
    if(before.pcbUuid!==after.pcbUuid||before.items.length!==after.items.length)throw Error('Text collection changed');
    const targetItem=before.items.find(a=>a.id===d.attributeId);
    if(!targetItem||targetItem.attributeSha256!==d.expectedAttributeSha256)throw Error('Text before-image is stale');
    const dx=p.x-targetItem.componentX,dy=p.y-targetItem.componentY;
    if(!Number.isFinite(dx)||!Number.isFinite(dy))throw Error('Native text before-image lacks the component pose');
    for(const old of before.items){
      const matches=after.items.filter(a=>a.id===old.id),actual=matches[0];
      if(matches.length!==1)throw Error('Text identity changed');
      const own=old.id===d.attributeId,parent=old.parentId===targetItem.parentId;
      const next={...old.attribute,...(own?{x:d.x,y:d.y}:parent?{x:old.attribute.x+dx,y:old.attribute.y+dy}:{})};
      const materialized=sourceSerializationChanges.find(change=>change.key===stableStringify(['PCB',before.pcbUuid,'ATTR',old.id])
        &&change.scope===(old.attribute.layerId===4?'unchanged-bottom-component-embedded-attribute-index-materialization'
          :'unchanged-top-component-embedded-attribute-index-materialization')&&change.field==='zIndex'
        &&change.before===next.zIndex&&change.after===actual.attribute.zIndex);
      if(materialized)next.zIndex=materialized.after;
      const expectedStyle={...next},actualStyle={...actual.attribute};
      delete expectedStyle.x;delete expectedStyle.y;delete actualStyle.x;delete actualStyle.y;
      const positionMatches=['x','y'].every(key=>Number.isFinite(actual.attribute[key])&&Math.abs(next[key]-actual.attribute[key])<=.000051);
      if(!positionMatches||stableStringify(expectedStyle)!==stableStringify(actualStyle)||!sameBox(translated(old.box,next.x-old.attribute.x,next.y-old.attribute.y),actual.box))throw Error('Native text state or BBox differs from the permitted translation');
    }
    return {ok:true,beforeSha256:before.sha256,afterSha256:after.sha256,attributeId:d.attributeId};
  }catch(error){return {ok:false,reconcile:true,message:error.message};}
}
