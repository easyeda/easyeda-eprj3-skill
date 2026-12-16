/* Export the already-saved, explicitly bound PCB. No geometry changes or implicit save. */
let A=__CLI__.args||{};
if(A.__argsFile){const file=await eda.sys_FileSystem.readFileFromFileSystem(A.__argsFile);if(!file)throw Error('Export arguments unavailable');A=JSON.parse(await file.text());}
const out={ok:false,exportId:A.exportId,pcbUuid:A.pcbUuid,files:[]};
try{
  if(!A.pcbUuid||!A.exportId||!A.exportDir)throw Error('Missing export binding');
  const info=await eda.dmt_Project.getCurrentProjectInfo();
  const matches=(info?.data||[]).filter(board=>board.pcb?.uuid===A.pcbUuid);
  if(matches.length!==1)throw Error('Bound PCB is not uniquely present in the loaded project');
  const tab=await eda.dmt_EditorControl.openDocument(A.pcbUuid);
  if(await eda.dmt_EditorControl.activateDocument(tab)!==true)throw Error('Bound PCB activation failed');
  const requests=[
    ['gerber.zip',()=>eda.pcb_ManufactureData.getGerberFile(A.exportId)],
    ['bom.csv',()=>eda.pcb_ManufactureData.getBomFile(A.exportId,'csv')],
    ['pnp.csv',()=>eda.pcb_ManufactureData.getPickAndPlaceFile(A.exportId,'csv','mm')],
    ['pcb-netlist.net',()=>eda.pcb_ManufactureData.getNetlistFile(A.exportId,'Protel2')],
  ];
  for(const [name,generate] of requests){
    const file=await generate();if(!file||!Number.isFinite(file.size)||file.size<=0)throw Error('Export returned no data: '+name);
    const saved=await eda.sys_FileSystem.saveFileToFileSystem(A.exportDir+'/'+name,file,undefined,true);
    if(saved!==true)throw Error('Export file save failed: '+name);
    out.files.push({name,bytes:file.size,saved:true});
  }
  out.ok=true;return out;
}catch(error){out.error=String(error.message||error);return out;}
finally{
  if(A.exportDir&&A.exportId){
    const receipt={...out,finished:true,at:new Date().toISOString()};
    const saved=await eda.sys_FileSystem.saveFileToFileSystem(A.exportDir+'/export-finished.json',new Blob([JSON.stringify(receipt)],{type:'application/json'}),undefined,true);
    if(saved!==true)throw Error('Export completion receipt could not be saved');
  }
}
