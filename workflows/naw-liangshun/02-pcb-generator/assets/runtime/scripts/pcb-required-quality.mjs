/** Required policy and independent native-copper gates. No generator metrics are accepted as proof. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { nativePcbGeometry } from './pcb-native-geometry.mjs';
import { junctionTeardropCoverage } from './pcb-detail-quality.mjs';
import { tearPolygon, teardropGeometryProof } from './pcb-junctions.mjs';
import { teardropClearanceContext, teardropClearanceFits, rememberTeardrop } from './pcb-teardrop-geometry.mjs';
import { nativeTeardrops, groundStitches } from './pcb-plane.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {validateSimplePolygon} from './pcb-polygon.mjs';
import {nativeFootprintBoundaries} from './pcb-footprint-boundary.mjs';
import {copperPolygonClearsKeepouts,prepareCopperBoundaryCheck,nativeCopperOutline} from './pcb-copper-boundary.mjs';
import {parseSimpleOutline} from './pcb-simple-outline.mjs';
import {postViaNeckAllowance,validPostViaNeck} from './pcb-post-via-neck.mjs';

const policyUrl = new URL('../../../references/design-rules/project-policy.json', import.meta.url);
const policyBytes=fs.readFileSync(policyUrl);
export const requiredPolicy = JSON.parse(policyBytes.toString('utf8'));
export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
export const objectHash = value => sha256(canonical(value));
const verifierDependencies=[
  'pcb-outward-fanout.mjs','pcb-placement-escapes.mjs','pcb-signal-escape.mjs','pcb-power-escape.mjs','pcb-pad-axis.mjs',
  'pcb-required-quality.mjs','pcb-post-via-neck.mjs','pcb-native-geometry.mjs','pcb-footprint-origin.mjs','pcb-detail-quality.mjs','pcb-junctions.mjs',
  'pcb-teardrop-geometry.mjs','pcb-rules.mjs','p2-pcbmaze.mjs','pcb-polygon.mjs','pcb-simple-outline.mjs',
  'pcb-copper-boundary.mjs','pcb-footprint-boundary.mjs','pcb-footprint-regions.mjs','pcb-connectivity.mjs','pcb-segment-geometry.mjs','pcb-orthogonal-inset.mjs','pcb-ground-access.mjs','pcb-plane.mjs',
  '../workflow/lib/edge-mount-allowances.mjs','../workflow/lib/native-mechanical-geometry.mjs',
  '../workflow/lib/placement-geometry.mjs','../workflow/lib/project-constraints.mjs',
  '../workflow/lib/board-thickness.mjs',
  '../workflow/lib/routing-style-policy.mjs',
  '../workflow/schema/edge-mount-allowances.schema.json',
  '../interactive/manufacturing-files.mjs','../interactive/manufacturing-geometry.mjs',
  '../design-rules-json/clearance-rules.json','../design-rules-json/pcb-routing-quality-rules.json',
];
const verifierFingerprint=()=>objectHash(verifierDependencies.map(name=>[name,sha256(fs.readFileSync(new URL(name,import.meta.url)))]));
const loadedVerifierSha256=verifierFingerprint(),loadedPolicySha256=sha256(policyBytes);
const grounds = new Set(['GND','AGND','DGND','PGND','GNDA','GNDD','VSS','VSSA','GROUND','EARTH']);
const powerName = /^(?:VCC|VDD|VBAT|VBUS|VIN|AVCC|DVCC|P\d+V|[+\-]?\d+V\d*|V\d+V\d*)$/i;
export const copperLayerIds = count => count === 2 ? [1,2] : count === 4 ? [1,2,15,16] : [];
const length = l => Math.hypot(l.x2-l.x1,l.y2-l.y1);
const exactGeometry = data => ({ ...data, pads: data.pads.map(p => ({ ...p, x: p.rx ?? p.x, y: p.ry ?? p.y })) });
const onePath = path => Array.isArray(path?.[0]) && path.length === 1 ? path[0] : path;
const status = checks => checks.some(c=>c.status==='FAIL') ? 'FAIL'
  : checks.some(c=>c.status==='NOT_VERIFIED') ? 'NOT_VERIFIED' : 'PASS';

export function buildRequiredPcbPolicy(circuit) {
  const pcb = circuit.pcb || {}, nets = circuit.nets || circuit.expectGroups || [], errors = [];
  const names = nets.filter(n=>n && typeof n.name==='string').map(n=>n.name), roles = {}, explicit = pcb.netRoles || {};
  if (!explicit || typeof explicit !== 'object' || Array.isArray(explicit)) errors.push('netRoles 必须为网络名到 ground/power/clock/signal 的映射');
  for (const [name, role] of Object.entries(explicit)) if (!names.includes(name) || !['ground','power','clock','signal'].includes(role)) errors.push('netRoles 无效: '+name);
  const declaredGrounds = pcb.groundNets;
  if (declaredGrounds != null && (!Array.isArray(declaredGrounds) || declaredGrounds.some(n=>!names.includes(n)))) errors.push('groundNets 必须引用当前网络');
  const declaredPower = pcb.powerNets ?? [];
  if (!Array.isArray(declaredPower)) errors.push('powerNets 必须为数组');
  const power = Array.isArray(declaredPower) ? declaredPower : [];
  for (const n of power) if (!n || !names.includes(typeof n==='string'?n:n.name)) errors.push('powerNets 引用未知网络');
  const powerNames = power.map(n=>typeof n==='string'?n:n?.name);
  if (new Set(powerNames).size !== powerNames.length) errors.push('powerNets 重复');
  for (const name of names) {
    const isGround = Array.isArray(declaredGrounds) && declaredGrounds.includes(name), isPower = powerNames.includes(name);
    if (isGround && isPower || explicit[name] && (isGround && explicit[name]!=='ground' || isPower && explicit[name]!=='power')) errors.push('网络角色冲突: '+name);
    const role = explicit[name] || (isGround ? 'ground' : isPower ? 'power' : declaredGrounds == null && grounds.has(name.toUpperCase()) ? 'ground' : powerName.test(name) ? 'power' : 'signal');
    roles[name] = { role, source: explicit[name] || isGround || isPower ? 'project' : role==='signal' ? 'unclassified-signal-default' : 'name-inference' };
  }
  const groundNets = names.filter(n=>roles[n].role==='ground');
  const powerNets = names.filter(n=>roles[n].role==='power').map(name=>{
    const item = power.find(p=>(typeof p==='string'?p:p?.name)===name);
    const settings = typeof item==='object' ? item : {};
    const widthMil = settings.widthMil ?? requiredPolicy.requiredQuality.power.defaultWidthMil;
    if (!Number.isFinite(widthMil) || widthMil<=0) errors.push('电源目标线宽无效: '+name);
    return { ...settings, name, widthMil, targetSource: settings.widthMil == null ? 'policy-default' : 'project' };
  });
  if (groundNets.length>1 && pcb.gndByPour!==false) errors.push('多个独立地网须有铜区验证器；当前禁止整板重叠铺铜');
  if (pcb.groundTrackExceptions?.length) errors.push('尚不支持地线例外的端点与长度验收，不能放行');
  const overrides=pcb.netWidths??{},signalWidth=pcb.signalWidthMil??requiredPolicy.routing.defaultSignalWidthMil;
  if(!Number.isFinite(signalWidth)||signalWidth<pcbRules.trackMin||signalWidth>pcbRules.trackMax)errors.push('signalWidthMil超出物理规则');
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))errors.push('netWidths须为网络名到mil宽度的映射');
  for(const name of Object.keys(overrides))if(!names.includes(name))errors.push('netWidths引用未知网络: '+name);
  const routeWidths={};
  for(const name of names){
    const power=powerNets.find(p=>p.name===name);
    const pair=(Array.isArray(pcb.differentialPairs)?pcb.differentialPairs:[]).find(p=>p && [p.positive??p.positiveNet,p.negative??p.negativeNet].includes(name));
    const target=power?.widthMil??pair?.widthMil??signalWidth;
    const width=overrides[name]??target;
    if(!Number.isFinite(width)||width<pcbRules.trackMin||width>pcbRules.trackMax || overrides[name]!=null && width<target)
      errors.push('目标线宽须满足角色/差分及物理最小最大值: '+name);
    routeWidths[name]=width;
  }
  for(const power of powerNets){
    const exceptions=power.neckExceptions;
    if(!Array.isArray(exceptions))continue;
    for(const e of exceptions.filter(e=>e&&Object.hasOwn(e,'postVia'))){
      const net=nets.find(n=>n.name===power.name),post=e.postVia;
      const pads=(net?.pins??[]).map(pin=>{const i=pin.lastIndexOf('.');return {ref:pin.slice(0,i),num:pin.slice(i+1),
        net:power.name,layer:post?.sourceLayer,through:false};});
      if(!validPostViaNeck(e,exceptions,pads,copperLayerIds(pcb.layers),power.name,pcb.planeLayers??[])
        ||e.minWidthMil<pcbRules.trackMin||e.minWidthMil>=routeWidths[power.name])errors.push('Invalid source-bound post-via power neck: '+power.name);
    }
  }
  const signalNeckExceptions=pcb.signalNeckExceptions??[],groundNeckExceptions=pcb.groundNeckExceptions??[],seenNecks=new Set();
  if(!Array.isArray(signalNeckExceptions))errors.push('signalNeckExceptions must be an array');
  if(!Array.isArray(groundNeckExceptions))errors.push('groundNeckExceptions must be an array');
  for(const {item,isGround} of [...(Array.isArray(signalNeckExceptions)?signalNeckExceptions.map(item=>({item,isGround:false})):[]),
    ...(Array.isArray(groundNeckExceptions)?groundNeckExceptions.map(item=>({item,isGround:true})):[])]){
    const net=nets.find(n=>n.name===item?.net);
    if(!net||!(isGround?pcb.gndByPour===false&&roles[item.net]?.role==='ground':['signal','clock'].includes(roles[item.net]?.role))||seenNecks.has(item.net)
      ||Object.keys(item).sort().join(',')!=='exceptions,net'||!Array.isArray(item.exceptions)||!item.exceptions.length){
      errors.push('Invalid or duplicate signal neck network');continue;}
    seenNecks.add(item.net);const pads=new Set();
    for(const e of item.exceptions){const key=e?.pad+'@'+e?.layer;
      if(!e||Object.keys(e).sort().join(',')!=='layer,maxDistanceMil,maxLengthMil,minWidthMil,pad,reason'
        ||!net.pins.includes(e.pad)||!copperLayerIds(pcb.layers).includes(e.layer)||pads.has(key)
        ||![e.minWidthMil,e.maxDistanceMil,e.maxLengthMil].every(v=>Number.isFinite(v)&&v>0)
        ||e.minWidthMil<pcbRules.trackMin||e.minWidthMil>=routeWidths[item.net]||typeof e.reason!=='string'||!e.reason.trim())
        errors.push('Invalid source-bound signal neck: '+item.net);
      pads.add(key);
    }
  }
  return { schema:'pcb-required-contract/v1', policyVersion:requiredPolicy.version, inputSha256:objectHash(circuit),
    ground:{ mode:pcb.gndByPour===false?'route':'pour-only', nets:groundNets }, powerNets, roles,routeWidths,
    ...(signalNeckExceptions.length?{signalNeckExceptions}:{}),
    ...(groundNeckExceptions.length?{groundNeckExceptions}:{}),
    teardrops:{ required:true, coveragePct:100 }, errors, ok:errors.length===0 };
}

/** Bind logical roles through actual pin membership; auto-generated EDA names are allowed. */
export function bindRequiredNetRoles(data,circuit,contract=buildRequiredPcbPolicy(circuit)){
  const mapping={},errors=[],used=new Set();
  for(const n of circuit.nets || circuit.expectGroups || []){
    const actual=new Set((n.pins||[]).map(pin=>data.pads.find(p=>p.ref+'.'+p.num===pin)?.net));
    if(!actual.size || actual.has(undefined) || actual.has('') || actual.size!==1){errors.push({net:n.name,reason:'原生焊盘与输入网络角色无法逐引脚绑定'});continue;}
    const net=[...actual][0];
    if(used.has(net))errors.push({net:n.name,reason:'不同输入网络被合并'});
    used.add(net);mapping[n.name]=net;
  }
  return {ok:!errors.length,mapping,errors,contract:{...contract,ground:{...contract.ground,nets:contract.ground.nets.map(n=>mapping[n]??n)},
    routeWidths:Object.fromEntries(Object.entries(contract.routeWidths).map(([n,w])=>[mapping[n]??n,w])),
    powerNets:contract.powerNets.map(p=>({...p,logicalName:p.name,name:mapping[p.name]??p.name})),
    ...(contract.signalNeckExceptions?{signalNeckExceptions:contract.signalNeckExceptions.map(p=>({...p,logicalName:p.net,net:mapping[p.net]??p.net}))}:{}),
    ...(contract.groundNeckExceptions?{groundNeckExceptions:contract.groundNeckExceptions.map(p=>({...p,logicalName:p.net,net:mapping[p.net]??p.net}))}:{})}};
}

export function verifyPowerTargetWidth(data, target) {
  data=exactGeometry(data);
  const lines = data.lines.filter(l=>l.net===target.name), violations = [], exceptions = target.neckExceptions || [];
  const consumed = new Map();
  const sharedPads=new Set(Array.isArray(exceptions)?exceptions.filter(e=>e?.postVia).map(e=>e.pad):[]);
  if (target.neckMaxMil>0 && !exceptions.length) return { status:'NOT_VERIFIED', reason:'neckMaxMil 不能替代限定焊盘/位置/最小宽度的 neckExceptions' };
  if (target.currentA && target.targetSource!=='project') return { status:'NOT_VERIFIED', reason:'声明电流的网络需要明确 widthMil；默认宽度不能证明载流' };
  if (!Array.isArray(exceptions) || exceptions.some(e=>!e || typeof e.pad!=='string' || !e.reason || !Number.isFinite(e.layer)
    || ![e.minWidthMil,e.maxLengthMil,e.maxDistanceMil].every(x=>Number.isFinite(x)&&x>0))) return {status:'NOT_VERIFIED',reason:'颈缩例外需 pad、layer、minWidthMil、maxLengthMil、maxDistanceMil 和 reason'};
  const layers=Array.isArray(data.copperLayers)?data.copperLayers:[1,2,15,16];
  if(exceptions.some(e=>Object.hasOwn(e,'postVia')&&!validPostViaNeck(e,exceptions,data.pads,layers,target.name,data.planeLayers??[])))
    return {status:'NOT_VERIFIED',reason:'Post-via neck must bind one source SMD pad, an exact via and the unchanged shared pad limit'};
  for (const l of lines) {
    if (l.w>=target.widthMil-.005) continue;
    if(sharedPads.size){
      const bounded=postViaNeckAllowance({...data,layers:Array.isArray(data.copperLayers)?data.copperLayers:[1,2,15,16],
        lines:data.lines.filter(line=>line!==l)},l,{net:target.name,widthMil:target.widthMil,exceptions});
      if(bounded){const e=exceptions.find(e=>e.pad===bounded.pad&&e.layer===bounded.layer);
        consumed.set(e,Math.max(consumed.get(e)||0,bounded.usedMil+bounded.segmentMil));continue;}
    }
    const candidate = exceptions.find(e=>{
      if(sharedPads.has(e.pad))return false;
      const p=data.pads.find(p=>(p.ref+'.'+p.num===e.pad || p.k===e.pad) && p.net===target.name && (p.through || p.layer===l.layer));
      return p && e.layer===l.layer && l.w>=e.minWidthMil-.005 && Math.max(Math.hypot(l.x1-p.x,l.y1-p.y),Math.hypot(l.x2-p.x,l.y2-p.y))<=e.maxDistanceMil+.005
        && (consumed.get(e)||0)+length(l)<=e.maxLengthMil+.005;
    });
    if(candidate) consumed.set(candidate,(consumed.get(candidate)||0)+length(l));
    else violations.push({ id:l.id, widthMil:l.w, lengthMil:length(l), layer:l.layer });
  }
  const pads=data.pads.filter(p=>p.net===target.name);
  return { status:violations.length?'FAIL':lines.length || pads.length<2?'PASS':'NOT_VERIFIED', targetMil:target.widthMil,
    segments:lines.length, violations, exceptions:[...consumed].map(([e,usedMil])=>({...e,usedMil})),
    reason:!lines.length && pads.length>=2?'电源没有可测走线；电源铺铜连接验收尚未实现':undefined,
    currentCapacity:'NOT_VERIFIED' };
}

export function verifyRequiredPcbQuality(raw, circuit, { cold, requireCold=true, teardropOptions = {} } = {}) {
  const logicalContract=buildRequiredPcbPolicy(circuit), checks=[];
  let contract=logicalContract;
  const add=(rule,s,detail={})=>checks.push({rule,status:s,...detail});
  const finish=()=>({schema:'pcb-required-quality/v1',status:status(checks),ok:status(checks)==='PASS',contract:logicalContract,resolvedContract:contract,checks});
  if(circuit.pcb?.layoutOnly){add('ROUTED_QUALITY','NOT_APPLICABLE',{reason:'仅布局，不能声明布线验收'});return {...finish(),status:'NOT_APPLICABLE',ok:false};}
  add('REQUIRED_CONTRACT',contract.ok?'PASS':'FAIL',{errors:contract.errors});
  if(!raw || ['pads','lines','vias','tears','solidFills','pours','fills','copperLayers','unsupportedCopper'].some(k=>!Array.isArray(raw[k]))){add('NATIVE_COPPER','NOT_VERIFIED',{reason:'缺少最终原生铜箔/层信息，不能采信执行计数'});return finish();}
  const data=exactGeometry(raw), layers=[...data.copperLayers].sort((a,b)=>a-b), expected=copperLayerIds(layers.length);
  const keepoutSource=raw.docs?.some(d=>d.docType==='FOOTPRINT'&&d.recs.some(r=>r.type==='REGION'&&[1,2,12,15,16,47].includes(r.body?.layerId)));
  if(keepoutSource){
    const boundaries=nativeFootprintBoundaries(raw),outline=raw.outline??nativeCopperOutline(raw),violations=[];
    if(!boundaries.ok)add('FOOTPRINT_COPPER_KEEPOUT','NOT_VERIFIED',{reason:boundaries.reason});
    else if(boundaries.copperKeepouts?.length){
      data.footprintBoundaries=boundaries;
      const clearance=circuit.pcb?.edgeClearanceMil??pcbRules.trackEdge,check=prepareCopperBoundaryCheck(outline,boundaries);
      for(const l of data.lines)if(check({...l,widthMil:l.w},clearance).status!=='PASS')violations.push({id:l.id,kind:'LINE'});
      for(const v of data.vias)if(check({...v,diameterMil:v.diameter},clearance).status!=='PASS')violations.push({id:v.id,kind:'VIA'});
      for(const f of [...data.solidFills,...data.tears])if(!copperPolygonClearsKeepouts(tearPolygon(onePath(f.path))?.map(p=>[p.x,p.y]),f.layer,boundaries,clearance))
        violations.push({id:f.id,kind:'FILL'});
      for(const p of data.pours)if(!copperPolygonClearsKeepouts(parseSimpleOutline(p.path).points,p.layerId,boundaries,clearance))
        violations.push({id:p.id,kind:'POUR'});
      add('FOOTPRINT_COPPER_KEEPOUT',violations.length?'FAIL':'PASS',{regions:boundaries.copperKeepouts.length,violations,
        scope:'Native line, via and FILL geometry plus enclosing pour polygons; antenna performance is not verified'});
    }
  }
  add('SUPPORTED_COPPER_PRIMITIVES',data.unsupportedCopper?.length?'NOT_VERIFIED':'PASS',{unsupported:data.unsupportedCopper||[]});
  const polygonErrors=[];for(const p of data.pads.filter(p=>p.shape==='POLYGON'))try{validateSimplePolygon(p.polygonPoints);if(p.layoutEnvelopeOnly)throw new Error('仅布局包围数据不能验收铜形');}catch(e){polygonErrors.push({pad:p.k,error:e.message});}
  if(polygonErrors.length){add('SUPPORTED_PAD_POLYGONS','NOT_VERIFIED',{errors:polygonErrors});return finish();}
  const dimensions=data.pads.every(p=>[p.x,p.y,p.hw,p.hh,p.ang].every(Number.isFinite) && p.hw>0 && p.hh>0)
    && data.lines.every(l=>[l.x1,l.y1,l.x2,l.y2,l.w].every(Number.isFinite) && l.w>0 && length(l)>.001)
    && data.vias.every(v=>[v.x,v.y,v.diameter,v.holeDiameter].every(Number.isFinite) && v.holeDiameter>0 && v.diameter>v.holeDiameter);
  add('NATIVE_COPPER_DIMENSIONS',dimensions?'PASS':'NOT_VERIFIED');
  if(!dimensions)return finish();
  const bound=bindRequiredNetRoles(data,circuit,logicalContract);contract=bound.contract;
  add('NET_ROLE_BINDING',bound.ok?'PASS':'NOT_VERIFIED',{mapping:bound.mapping,errors:bound.errors});
  add('ACTIVE_COPPER_LAYERS',expected.length && JSON.stringify(layers)===JSON.stringify(expected)?'PASS':'NOT_VERIFIED',{actual:layers});
  const ghost=[...data.lines,...data.tears,...data.solidFills,...data.pours.map(p=>({id:p.id,layer:p.layerId}))].filter(l=>!layers.includes(l.layer));
  add('COPPER_ON_ACTIVE_LAYERS',ghost.length?'FAIL':'PASS',{violations:ghost.map(l=>l.id)});
  const tears=[...data.tears.map(t=>({...t,path:onePath(t.path)})),...data.solidFills.filter(f=>f.fillStyle==='SOLID').map(f=>({...f,refs:[],path:onePath(f.path)}))];
  const unsupported=[...data.tears,...data.solidFills].filter(t=>!tearPolygon(onePath(t.path)) || t.source==='FILL' && t.fillStyle!=='SOLID');
  try {
    const proof=junctionTeardropCoverage(data,tears,{groundNets:contract.ground.nets});
    const ctx=teardropClearanceContext(data, teardropOptions), clearance=[];
    for(const t of tears){const ps=tearPolygon(t.path);if(!ps)continue;
      if(!teardropClearanceFits(ps,t,ctx))clearance.push(t.id);rememberTeardrop(ctx,ps,t);}
    const used = proof.covered.length, total=used+proof.missing.length;
    add('TEARDROP_GEOMETRY',unsupported.length || proof.notVerified.length?'NOT_VERIFIED':proof.ok && !clearance.length?'PASS':'FAIL',
      { applicable:total,covered:used,coveragePct:total?100*used/total:null,notApplicable:proof.notApplicable,
        missing:proof.missing,notVerified:proof.notVerified,invalid:proof.invalidTeardrops,unknownRefs:proof.unknownIds,
        unsupported:unsupported.map(t=>t.id),clearanceViolations:clearance,
        reason:!total?'没有可测的收窄交界；非使用默认100%':undefined });
  } catch(e){add('TEARDROP_GEOMETRY','NOT_VERIFIED',{reason:e.message});}
  for(const net of contract.ground.nets){
    if(contract.ground.mode!=='pour-only'){add('GROUND:'+net,'NOT_APPLICABLE',{reason:'项目明确选择走线接地'});continue;}
    const traces=data.lines.filter(l=>l.net===net);
    add('GROUND_NO_TRACKS:'+net,traces.length?'FAIL':'PASS',{violations:traces.map(l=>l.id)});
    const absent=[],invalid=[];
    for(const layer of layers){const pours=data.pours.filter(p=>p.netName===net && p.layerId===layer && p.keepIsland===false);
      const valid=pours.some(p=>data.fills.some(f=>f.pourId===p.id && Array.isArray(f.pourFill) && f.pourFill.some(s=>s.fill===true && Array.isArray(s.path)
        && s.path.some(path=>Array.isArray(path) && path.length>=8 && path.filter(Number.isFinite).length>=6 && (path.includes('ARC') || !!tearPolygon(path))))));
      if(!valid)absent.push(layer);
      if(pours.some(p=>p.pourType?.pourType!=='SOLID'))invalid.push(layer);
    }
    add('GROUND_POUR_MATERIALIZED:'+net,absent.length || invalid.length?'FAIL':'PASS',{layers,missingLayers:absent,invalidLayers:invalid,
      scope:'原生 POUR 与对应 POURED 实体存在；连通由绑定同一产物的冷开原生 DRC 验收，尚无独立铺铜连通求解器'});
    if(requireCold){const actual=cold?.pcb?.ground;
      const missing=layers.filter(layer=>!Array.isArray(actual) || !actual.some(p=>p.net===net && p.layer===layer && p.fillCount>0));
      add('COLD_GROUND_POUR:'+net,!Array.isArray(actual)?'NOT_VERIFIED':missing.length?'FAIL':'PASS',{missingLayers:missing});}
  }
  const powerNames=new Set(contract.powerNets.map(p=>p.name));
  const scopedSignalWidths=new Map([...(contract.signalNeckExceptions??[]),...(contract.groundNeckExceptions??[])].map(item=>[item.net,verifyPowerTargetWidth(data,
    {name:item.net,widthMil:contract.routeWidths[item.net],neckExceptions:item.exceptions})]));
  const narrowSignals=data.lines.filter(l=>!powerNames.has(l.net) && (!Number.isFinite(contract.routeWidths[l.net])||l.w<contract.routeWidths[l.net]-.005)
    &&(!scopedSignalWidths.has(l.net)||!['PASS','FAIL'].includes(scopedSignalWidths.get(l.net).status)
      ||scopedSignalWidths.get(l.net).violations.some(v=>v.id===l.id)));
  add('ROUTED_TARGET_WIDTHS',narrowSignals.length?'FAIL':'PASS',{targets:contract.routeWidths,violations:narrowSignals.map(l=>({id:l.id,net:l.net,width:l.w,target:contract.routeWidths[l.net]}))});
  for(const target of contract.powerNets)add('POWER_WIDTH:'+target.name,...(()=>{const {status,...d}=verifyPowerTargetWidth(data,{...target,widthMil:Math.max(target.widthMil,contract.routeWidths[target.name])});return [status,d];})());
  if(requireCold){const p=cold?.pcb;
    add('COLD_NATIVE_DRC',!p || p.drcPassed==null || p.drcCount==null || p.copperLayers==null?'NOT_VERIFIED':p.drcPassed===true && p.drcCount===0 && !p.drcErr && p.copperLayers===layers.length?'PASS':'FAIL',
      {passed:p?.drcPassed,count:p?.drcCount,copperLayers:p?.copperLayers});}
  return finish();
}

/** Generate candidates from actual geometry. Failed candidates stay required; no safe-subset coverage. */
export function planRequiredTeardrops(raw,circuit,options={}){
  const data=exactGeometry(raw), plan=nativeTeardrops(data,options);
  const existing=[...data.tears,...data.solidFills.filter(t=>t.fillStyle==='SOLID')].map(t=>({...t,path:onePath(t.path)}));
  const requirements=[...plan.tears,...plan.missing].map(t=>{
    const matches=t.joint.pad ? data.pads.filter(p=>t.jointId ? p.id===t.jointId : p.k===t.joint.pad)
      : [data.vias[t.joint.via]].filter(Boolean);
    if(matches.length!==1)throw new Error('Teardrop physical joint identity is not unique');
    return {entry:t,joint:matches[0],line:data.lines[t.line]};
  });
  const covers=(tear,required)=>tear.net===required.entry.net && tear.layer===required.entry.layer
    && teardropGeometryProof(tear,required.joint,required.line,required.entry.direction).ok;
  const remaining=new Set(requirements.flatMap((r,i)=>existing.some(e=>covers(e,r))?[]:[i]));
  const existingCovered=requirements.length-remaining.size;
  // One physical taper can cover several nearby exits. Select by measured
  // coverage after native quantization, never by reference identity or count.
  const candidates=plan.tears.map(t=>({...t,path:t.path.map(v=>typeof v==='number'?Math.round(v*10000)/10000:v)}));
  const coverage=candidates.map(t=>requirements.flatMap((r,i)=>remaining.has(i)&&covers(t,r)?[i]:[]));
  const tears=[];
  while(remaining.size){
    let best=-1,score=0;
    for(let i=0;i<candidates.length;i++){
      const count=coverage[i].filter(j=>remaining.has(j)).length;
      if(count>score){score=count;best=i;}
    }
    if(best<0)break;
    tears.push(candidates[best]);
    for(const i of coverage[best])remaining.delete(i);
  }
  const missing=[...remaining].map(i=>{const {path,asymmetric,...entry}=requirements[i].entry;
    return {...entry,reason:'No clearance-checked candidate proves this exit after native quantization'};});
  return {...plan,ok:!missing.length,tears,missing,
    selection:{generated:plan.tears.length,required:requirements.length,existingCovered,selected:tears.length},
    contractSha256:objectHash(buildRequiredPcbPolicy(circuit)),sourceSha256:objectHash(raw)};
}

/** Generic stitching, no ground LINE and no via-in-pad. Final pour/DRC must prove connection. */
export function planRequiredGroundStitches(raw,circuit){
  const data=exactGeometry(raw),bound=bindRequiredNetRoles(data,circuit),nets=bound.contract.ground.nets;
  if(!bound.ok)return {ok:false,errors:bound.errors};
  if(bound.contract.ground.mode!=='pour-only' || !nets.length)return {ok:true,vias:[],reason:'项目未启用地网铺铜'};
  if(nets.length!==1)return {ok:false,errors:['多个独立地网尚无铜区规划验证器']};
  const values=(circuit.pcb?.outline||[]).filter(v=>typeof v==='number'),ps=[];
  for(let i=0;i<values.length;i+=2)ps.push({x:values[i],y:values[i+1]});
  const xs=[...new Set(ps.map(p=>p.x))],ys=[...new Set(ps.map(p=>p.y))];
  if(xs.length!==2 || ys.length!==2 || ps.length!==5 || ps.some((p,i)=>i<4 && p.x!==ps[i+1].x && p.y!==ps[i+1].y))
    return {ok:false,errors:['地网缝合目前只支持已明确的轴对齐矩形板框；异形板不能用包围盒放行']};
  const bounds={minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)};
  const outlineSegs=ps.slice(1).map((p,i)=>({x1:ps[i].x,y1:ps[i].y,x2:p.x,y2:p.y}));
  const lines=data.lines.map(l=>({...l,w:Math.max(l.w,bound.contract.powerNets.find(p=>p.name===l.net)?.widthMil||0)}));
  return {ok:true,vias:groundStitches({...data,lines,bounds,outlineSegs,slots:[]},{net:nets[0]}),net:nets[0],
    reason:'由实际焊盘、走线、孔及板边净空生成；与铺铜的真实连接由后续原生实体和冷开DRC验收'};
}

export function verifyRequiredPcbFile(file,circuit,{cold,coldBinding,...options}={}){
  const artifactSha256=sha256(fs.readFileSync(file)), contract=buildRequiredPcbPolicy(circuit);
  let report;
  try{report=verifyRequiredPcbQuality(nativePcbGeometry(file),circuit,{cold,...options});}
  catch(e){report={schema:'pcb-required-quality/v1',ok:false,status:'NOT_VERIFIED',contract,checks:[{rule:'NATIVE_COPPER',status:'NOT_VERIFIED',reason:e.message}]};}
  if(options.requireCold!==false && !circuit.pcb?.layoutOnly){
    const valid=coldBinding?.pcbSha256===artifactSha256 && coldBinding?.coldEvidenceSha256===objectHash(cold)
      && coldBinding?.inputSha256===objectHash(circuit) && coldBinding?.contractSha256===objectHash(contract);
    report.checks.push({rule:'COLD_ARTIFACT_BINDING',status:valid?'PASS':'NOT_VERIFIED',reason:valid?undefined:'缺少或不匹配的产物/输入/规则/冷开证据哈希'});
    report.status=status(report.checks);report.ok=report.status==='PASS';
  }
  if(verifierFingerprint()!==loadedVerifierSha256 || sha256(fs.readFileSync(policyUrl))!==loadedPolicySha256){
    report.checks.push({rule:'VERIFIER_VERSION_STABLE',status:'NOT_VERIFIED',reason:'验证器/策略在进程运行期间变化，须启动新进程重新验收'});
    report.status=status(report.checks);report.ok=false;
  }
  return {...report,artifactSha256,inputSha256:objectHash(circuit),contractSha256:objectHash(contract),policySha256:sha256(fs.readFileSync(policyUrl)),
    verifierSha256:loadedVerifierSha256,
    scope:'必需铜箔规则；不证明载流/阻抗/RF/完整机械DFM。冷开证据须由受信执行器产生。'};
}
