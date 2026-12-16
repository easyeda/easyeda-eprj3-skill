/* Historical filename retained. Required finishing uses the shared contract.
   Ground uses pours only; never creates ordinary ground LINE/fanout.
   Node plans teardrops separately from actual native copper. */
const raw=__CLI__.args||{};
let A=raw;
if(raw.__argsFile){const f=await eda.sys_FileSystem.readFileFromFileSystem(raw.__argsFile);if(!f)throw new Error('参数文件缺失');A=JSON.parse(await f.text());}
const out={ok:false,fanout:{attempted:false,placed:[],failed:[],reason:'pour-only 不生成普通地线'},
  teardrops:{attempted:false,coveragePct:null,reason:'由 Node 原生几何规划并独立验收'},
  powerWidth:{changed:0,targets:{},widths:{},failed:[]}};
try{
  if(!A.contract?.ok || !Array.isArray(A.contract.powerNets))throw new Error('缺少有效的必需规则合同');
  const info=await eda.dmt_Project.getCurrentProjectInfo();
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  const lines=await eda.pcb_PrimitiveLine.getAll();
  out.stitches={created:[],failed:[]};
  if(!Array.isArray(A.stitches))throw new Error('缺实际几何缝合孔计划');
  for(const v of A.stitches){
    if(A.contract.ground.mode!=='pour-only' || !A.contract.ground.nets.includes(v.net))throw new Error('缝合孔地网与合同不一致');
    const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeDiameter,v.diameter,0);
    if(!via)out.stitches.failed.push(v);else out.stitches.created.push({...v,id:via.getState_PrimitiveId()});
  }
  for(const target of A.contract.powerNets){
    out.powerWidth.targets[target.name]=target.widthMil;
    for(const l of lines){
      if(l.getState_Net()!==target.name)continue;
      const before=l.getState_LineWidth(),id=l.getState_PrimitiveId();
      if(!Number.isFinite(before)){out.powerWidth.failed.push({id,reason:'无法读取线宽'});continue;}
      const required=Math.max(target.widthMil,A.contract.routeWidths?.[target.name]??0);
      if(before<required-.005){
        if(target.neckExceptions?.length)(out.powerWidth.deferredNeckChecks??=[]).push({id,net:target.name,actual:before,required,reason:'必须由最终原生几何验收器逐段验证限定收颈，不在EDA内改宽'});
        else out.powerWidth.failed.push({id,net:target.name,actual:before,target:required,reason:'最终电源线低于目标；须回到路由器重布，禁止事后强行加粗'});
      }
    }
  }
  // No fallback to 8mil. Clearance failures require rerouting, not weaker acceptance.
  for(const p of await eda.pcb_PrimitivePour.getAll())await p.rebuildCopperRegion();
  out.saved=(await eda.pcb_Document.save())===true;
  out.ok=out.saved && out.powerWidth.failed.length===0 && out.stitches.failed.length===0;
  if(!out.ok)out.error='实际目标线宽/缝合孔/保存未通过';
  return out;
}catch(e){out.error=String(e.message||e);return out;}
