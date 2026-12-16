/** Bind incremental copper rules to the same source-net contract as final verification. */
import {buildRequiredPcbPolicy,bindRequiredNetRoles,objectHash} from '../scripts/pcb-required-quality.mjs';
import {pcbRules} from '../scripts/pcb-rules.mjs';
import {ProtocolError} from './protocol.mjs';
import {targetWidth,neckAllowance,postViaNeckBudgetChecks} from './guard.mjs';
import {padLayerCompatible} from './geometry.mjs';
import {validPostViaNeck} from '../scripts/pcb-post-via-neck.mjs';
import {bindGpioBundle,gpioRequestMatches} from './gpio-bundle.mjs';

export const REQUIRED_ROUTING_ACTIONS=Object.freeze(['create_segment','create_via','connect_path','replace_copper']);
const fail=(message,detail)=>{throw new ProtocolError('CONSTRAINT_VIOLATION',message,detail);};
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

/** This function only reads its arguments; no save, native-file parse, or EDA call is needed. */
export function bindRequiredRoutingRules(board,rules,circuit){
  const nets=circuit?.nets??circuit?.expectGroups;
  if(!circuit||!Array.isArray(nets)||!nets.length)fail('必需布线规则缺少源网络契约');
  if(!Array.isArray(board?.components)||board.readIntegrity?.complete===false)fail('必需布线规则需要完整实际焊盘读回');
  const logicalPins=new Map(),names=new Set();
  for(const net of nets){
    if(!net||typeof net.name!=='string'||!net.name||names.has(net.name)||!Array.isArray(net.pins)||!net.pins.length)
      fail('源网络契约含空网络、重复网络或缺失引脚');
    names.add(net.name);
    for(const pin of net.pins){
      if(typeof pin!=='string'||pin.lastIndexOf('.')<=0||pin.endsWith('.')||logicalPins.has(pin))
        fail('源网络契约含无效或重复引脚',{pin});
      logicalPins.set(pin,net.name);
    }
  }
  const pads=[],byPin=new Map();
  for(const component of board.components){
    if(typeof component.ref!=='string'||!component.ref||!Array.isArray(component.pads))fail('实际器件缺少位号或完整焊盘');
    for(const pad of component.pads){
      const num=pad.padNumber;
      if(num===undefined||num===null||String(num)===''||typeof pad.net!=='string')fail('实际焊盘缺少编号或网络归属');
      const pin=component.ref+'.'+num,p={ref:component.ref,num:String(num),net:pad.net,layerId:pad.layerId,layer:pad.layerId,through:pad.through};
      pads.push(p);
      if(!byPin.has(pin))byPin.set(pin,[]);
      byPin.get(pin).push(p);
      if(p.net&&!logicalPins.has(pin))fail('实际焊盘网络不在源契约中',{pin,net:p.net});
    }
  }
  for(const [pin,logicalNet] of logicalPins){
    const matches=byPin.get(pin),actual=new Set(matches?.map(pad=>pad.net));
    if(!matches?.length||actual.has('')||actual.size!==1)
      fail('源网络与全部实际物理焊盘无法绑定（缺失或拆分）',{pin,logicalNet,actual:[...actual]});
  }
  let contract;
  try{contract=buildRequiredPcbPolicy(circuit);}
  catch(error){fail('必需布线契约无效：'+error.message);}
  if(!contract.ok)fail('必需布线契约未通过验证',{errors:contract.errors});
  const bound=bindRequiredNetRoles({pads},circuit,contract);
  if(!bound.ok)fail('源网络角色无法绑定实际网络（含网络合并）',{errors:bound.errors});
  const widths=bound.contract.routeWidths,actualNames=new Set(Object.values(bound.mapping));
  for(const [net,width] of Object.entries(widths))if(!Number.isFinite(width)||width<=0)
    fail('必需布线目标线宽无效',{net,width});
  for(const net of actualNames)if(!own(widths,net)||!Number.isFinite(widths[net])||widths[net]<=0)
    fail('实际网络缺少必需布线目标线宽',{net});
  for(const field of ['lines','vias'])for(const copper of board[field]||[])
    if(typeof copper.net!=='string'||!actualNames.has(copper.net))fail('实际铜箔网络不在源契约中',{kind:field,net:copper.net});
  const neckExceptions={};
  const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:[];
  for(const power of [...bound.contract.powerNets,...[...(bound.contract.signalNeckExceptions??[]),...(bound.contract.groundNeckExceptions??[])].map(s=>
    ({name:s.net,logicalName:s.logicalName,neckExceptions:s.exceptions}))]){
    const exceptions=power.neckExceptions??[];
    if(!Array.isArray(exceptions))fail('电源颈缩例外必须为数组',{net:power.name});
    const seen=new Set();
    for(const exception of exceptions){
      const key=exception?.pad+'@'+exception?.layer;
      if(!exception||typeof exception.pad!=='string'||typeof exception.reason!=='string'||!exception.reason.trim()
        ||!layers.includes(exception.layer)||![exception.minWidthMil,exception.maxDistanceMil,exception.maxLengthMil].every(value=>Number.isFinite(value)&&value>0)
        ||exception.minWidthMil<pcbRules.trackMin||exception.minWidthMil>widths[power.name]
        ||logicalPins.get(exception.pad)!==power.logicalName
        ||!(own(exception,'postVia')
          ?bound.contract.powerNets.includes(power)&&validPostViaNeck(exception,exceptions,pads,layers,power.name,rules.planeLayers)
          :byPin.get(exception.pad)?.some(pad=>padLayerCompatible(pad,exception.layer)))||seen.has(key))
        fail('电源颈缩例外未绑定有效焊盘、层、线宽、距离、长度和原因',{net:power.name,exception});
      seen.add(key);
    }
    if(exceptions.length)neckExceptions[power.name]=exceptions.map(exception=>({...exception}));
  }
  const roles=Object.fromEntries(Object.entries(contract.roles).map(([logical,role])=>[bound.mapping[logical],{...role,logicalName:logical}]));
  let gpio;
  if(own(circuit.pcb??{},'gpioBundle')){
    try{gpio=bindGpioBundle(board,circuit.pcb,roles,widths);}catch(e){fail(e.message);}
    for(const n of gpio.fine)widths[n]=gpio.paths.get(n).widthMil;
  }
  const requiredRouting={schema:'pcb-required-routing-rules/v1',contractSha256:objectHash(contract),
    inputSha256:contract.inputSha256,mapping:{...bound.mapping},roles,routeWidths:{...widths}};
  return {...rules,...(gpio?{gpio}:{}),source:'source-required-contract',netWidths:{...widths},
    powerNets:Object.fromEntries(bound.contract.powerNets.map(power=>[power.name,power.widthMil])),neckExceptions,
    groundNets:new Set(bound.contract.ground.nets),gndByPour:bound.contract.ground.mode==='pour-only',
    roleContext:{groundNets:[...bound.contract.ground.nets],powerNets:bound.contract.powerNets.map(power=>({...power})),
      netRoles:Object.fromEntries(Object.entries(roles).map(([name,value])=>[name,value.role]))},
    requiredRouting};
}

/** Recovery must not commit an old narrow request merely because its copper was read back. */
export function verifyRequiredRoutingRequest(board,request,rules){
  if(!rules?.requiredRouting)return {ok:true,checks:[]};
  if(!['create_segment','create_via','connect_path'].includes(request.action))
    return {ok:false,checks:[{rule:'REQUIRED_ROUTING_ACTION',status:'FAIL',action:request.action}]};
  const p=request.parameters||{},checks=[];
  if(rules.gpio)checks.push({rule:'GPIO_BOUND_TOP_PATH',status:gpioRequestMatches(request,rules.gpio)?'PASS':'FAIL'});
  const segments=request.action==='create_segment'?[p]:request.action==='connect_path'?(p.segments||[]):[];
  const nets=[p.net,...segments.map(segment=>segment.net??p.net),...(p.vias||[]).map(via=>via.net??p.net)];
  for(const net of new Set(nets)){
    const present=typeof net==='string'&&own(rules.requiredRouting.routeWidths,net);
    checks.push({rule:'REQUIRED_NET_BINDING',status:present?'PASS':'FAIL',net});
    if(present&&rules.gndByPour&&rules.groundNets.has(net))checks.push({rule:'GROUND_STRATEGY',status:'FAIL',net});
  }
  let virtual=board;
  for(const segment of segments){
    const net=segment.net??p.net;
    if(!own(rules.requiredRouting.routeWidths,net))continue;
    const target=targetWidth(net,rules),width=segment.widthMil??p.widthMil,full=Number.isFinite(width)&&width+1e-6>=target.widthMil;
    const line={...segment,net,widthMil:width};
    const neck=!full&&Number.isFinite(width)?neckAllowance(virtual,line,rules,net,width,target.widthMil):null;
    checks.push({rule:'TRACE_WIDTH',status:full||neck?'PASS':'FAIL',net,widthMil:width,requiredMil:target.widthMil,...(neck?{neckException:neck}:{})});
    virtual={...virtual,lines:[...(virtual.lines||[]),line]};
  }
  checks.push(...postViaNeckBudgetChecks(virtual,rules,nets).filter(c=>c.status==='FAIL'));
  return {ok:checks.every(check=>check.status!=='FAIL'),checks};
}
