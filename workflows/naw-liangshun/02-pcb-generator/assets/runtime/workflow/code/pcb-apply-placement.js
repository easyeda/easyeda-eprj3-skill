/* Component-origin placement only. Never creates tracks, vias or pours. */
const A=__CLI__.args||{},out={ok:false,moved:[]};
try{
  const cs=await eda.pcb_PrimitiveComponent.getAll();
  for(const c of cs){const ref=c.getState_Designator(),p=A.positions[ref],id=c.getState_PrimitiveId();if(!p)throw new Error('缺少器件布局: '+ref);
    await eda.pcb_PrimitiveComponent.modify(id,{primitiveLock:false});
    const r=await eda.pcb_PrimitiveComponent.modify(id,{x:p.x,y:p.y,rotation:p.rotation,layer:p.layer,primitiveLock:p.locked});if(!r)throw new Error('放件失败: '+ref);out.moved.push(ref);}
  for(const c of await eda.pcb_PrimitiveComponent.getAll()){const p=A.positions[c.getState_Designator()];if(c.getState_Layer()!==p.layer||Math.hypot(c.getState_X()-p.x,c.getState_Y()-p.y)>.11||Math.abs(((c.getState_Rotation()-p.rotation)%360+360)%360)>.11)throw new Error('布局读回不一致: '+c.getState_Designator());}
  out.saved=await eda.pcb_Document.save()===true;
  await eda.pcb_Document.zoomToBoardOutline();await new Promise(r=>setTimeout(r,1500));
  const info=await eda.dmt_Project.getCurrentProjectInfo(),tab=await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  const img=await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
  out.previewSaved=await eda.sys_FileSystem.saveFileToFileSystem(A.exportDir+'/pcb-layout.png',img,undefined,true)===true;
  out.ok=out.saved&&out.previewSaved;return out;
}catch(e){out.error=String(e.message||e);return out;}
