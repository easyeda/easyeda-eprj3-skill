/* Apply Node-planned, same-net/layer solid copper. Never delete existing fills. */
const raw=__CLI__.args||{};
let A=raw;
if(raw.__argsFile){const f=await eda.sys_FileSystem.readFileFromFileSystem(raw.__argsFile);if(!f)throw new Error('泪滴参数文件缺失');A=JSON.parse(await f.text());}
const out={ok:false,created:[],failed:[],coveragePct:null};
try{
  if(!Array.isArray(A.tears))throw new Error('缺实际几何泪滴计划');
  for(const t of A.tears){
    if(!t.net || ![1,2,15,16].includes(t.layer) || !Array.isArray(t.path))throw new Error('无效泪滴计划');
    const polygon=eda.pcb_MathPolygon.createPolygon(t.path);
    const fill=await eda.pcb_PrimitiveFill.create(t.layer,polygon,t.net,0,0,false);
    if(!fill)out.failed.push({net:t.net,layer:t.layer});
    else out.created.push({id:fill.getState_PrimitiveId(),net:t.net,layer:t.layer});
  }
  for(const p of await eda.pcb_PrimitivePour.getAll())await p.rebuildCopperRegion();
  out.saved=(await eda.pcb_Document.save())===true;
  const info=await eda.dmt_Project.getCurrentProjectInfo();
  const tab=await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await eda.pcb_Document.zoomToBoardOutline();
  const img=await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
  out.shot={saved:(await eda.sys_FileSystem.saveFileToFileSystem(A.exportDir+'/pcb.png',img,undefined,true))===true};
  out.ok=out.saved && out.failed.length===0 && out.shot.saved;
  return out;
}catch(e){out.error=String(e.message||e);return out;}
