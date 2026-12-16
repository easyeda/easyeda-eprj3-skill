/* View-only captures. Preserve design, component positions and the original view. */
const A=__CLI__.args||{},out={ok:false,images:[]};
let layers,current;
try{
  let info;
  for(let i=0;i<30;i++){
    info=await eda.dmt_Project.getCurrentProjectInfo();
    if(info?.data?.[0]?.pcb?.uuid)break;
    await new Promise(r=>setTimeout(r,1000));
  }
  if(!info?.data?.[0]?.pcb?.uuid)throw new Error('预览等待PCB结构加载超时');
  const tab=await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await new Promise(r=>setTimeout(r,1500));
  layers=await eda.pcb_Layer.getAllLayers();current=await eda.pcb_Layer.getCurrentLayer();
  await eda.pcb_Document.zoomToBoardOutline();
  for(const [name,side,silk]of [['top',1,3],['bottom',2,4]]){
    if(await eda.pcb_Layer.setLayerVisible([side,silk,11,12,47],true)!==true)throw new Error('预览图层切换失败: '+name);
    await eda.pcb_Layer.selectLayer(side);
    await new Promise(r=>setTimeout(r,1000));
    const img=await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
    const file=A.exportDir+'/pcb-layout-'+name+'.png';
    if(await eda.sys_FileSystem.saveFileToFileSystem(file,img,undefined,true)!==true)throw new Error('预览保存失败: '+name);
    out.images.push({side:name,file});
  }
  out.ok=true;
}catch(e){out.error=String(e.message||e);}
finally{
  if(layers){try{
    const visible=layers.filter(l=>l.layerStatus===1).map(l=>l.id),hidden=layers.filter(l=>l.layerStatus===2).map(l=>l.id);
    if(visible.length)await eda.pcb_Layer.setLayerVisible(visible);
    if(hidden.length)await eda.pcb_Layer.setLayerInvisible(hidden);
    if(current?.id!=null)await eda.pcb_Layer.selectLayer(current.id);
    out.viewRestored=true;
  }catch(e){out.viewRestored=false;out.restoreError=String(e.message||e);out.ok=false;}}
}
return out;
