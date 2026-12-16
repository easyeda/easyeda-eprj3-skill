/** Project-bound ground/reference subchecks. Fill counts never prove continuous return paths. */
export function groundReferenceQuality(data,{native,engine,project}={}) {
  const pcb=project?.pcb||project;
  const pending=reason=>({status:'NOT_VERIFIED',reason});
  if(!pcb)return pending('缺少当前工程地网/铺铜/参考层约束，不能套用四层GND样板');
  if(pcb.gndByPour===false)return {status:'NOT_APPLICABLE',reason:'当前工程明确采用地网走线；此项仅核对铺铜与参考层'};
  const config=pcb.groundPour,net=config?.net,declared=pcb.groundNets;
  if(typeof net!=='string'||!net||!Array.isArray(config.layers)||!config.layers.length
    ||new Set(config.layers).size!==config.layers.length)return pending('缺少显式 groundPour.net/layers');
  if(declared&&(!Array.isArray(declared)||declared.length!==1||declared[0]!==net))return pending('多个独立地网或地网声明不一致，尚无对应验证器');
  const layers=native?.copperLayers??data.copperLayers;
  if(!Array.isArray(layers)||![2,4].includes(layers.length)||new Set(layers).size!==layers.length)
    return pending('未取得完整且受支持的实际铜层集合');
  const badLayers=config.layers.filter(l=>!layers.includes(l));
  if(badLayers.length)return {status:'FAIL',reason:'铺铜声明包含未启用铜层',badLayers};
  const pours=native?.pours||[],missing=config.layers.filter(layer=>!pours.some(p=>p.layerId===layer&&p.netName===net&&p.keepIsland===false));
  const reference=pcb.referencePlane;
  if(reference&&(!layers.includes(reference.layerId)||reference.net!==net||!config.layers.includes(reference.layerId)))
    return {status:'FAIL',reason:'显式参考层未启用、未铺铜或网络不一致',reference};
  const wrongCopper=reference?(data.lines||[]).filter(l=>l.layer===reference.layerId&&l.net!==reference.net):[];
  const filled=config.layers.map(layer=>({layer,filled:(engine?.ground||[]).some(f=>f.layer===layer&&f.fillCount>0
    &&(f.net===net||f.netName===net||pours.some(p=>p.id===f.pourId&&p.netName===net&&p.layerId===layer)))}));
  const configurationOk=!missing.length&&!wrongCopper.length;
  return {status:!configurationOk?'FAIL':'NOT_VERIFIED',net,actualLayers:layers,pourLayers:config.layers,missingPourLayers:missing,
    reference:reference||null,foreignReferenceCopper:wrongCopper,filled,configurationStatus:configurationOk?'PASS':'FAIL',
    filledLayersStatus:filled.every(f=>f.filled)?'PASS':'NOT_VERIFIED',continuityStatus:'NOT_VERIFIED',
    reason:!configurationOk?'原生铺铜配置或显式参考层铜箔违规':'配置/填充分项不代替平面连续性、地连通及冷开DRC证据'};
}
