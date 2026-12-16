/* A one-shot, add-only rule setup on an isolated, still-unrouted PCB. */
const a=__CLI__.args;
const info=await eda.dmt_Project.getCurrentProjectInfo();
if(!a.pcbUuid||info?.data?.length!==1||info.data[0].pcb?.uuid!==a.pcbUuid||info.data[0].schematic?.uuid!==a.schematicUuid)throw Error('GPIO document changed');
await eda.dmt_EditorControl.openDocument(a.pcbUuid);
if(await eda.dmt_EditorControl.waitForDocumentReady(a.pcbUuid,30000)!==true)throw Error('Document not ready');
const names=new Set(a.nets),tag='GPIO_TOP_FINE';
if(!names.size||names.size!==a.nets.length||names.size>128||!a.confirmed||!Number.isFinite(a.deadline)||Date.now()>=a.deadline||
   (await eda.pcb_PrimitiveComponent.getAll()).length!==a.components||(await eda.pcb_PrimitiveLine.getAll()).length||
   (await eda.pcb_PrimitiveVia.getAll()).length||(await eda.pcb_PrimitivePour.getAll()).length||
   (await eda.pcb_PrimitiveFill.getAll()).some(f=>[1,2,15,16].includes(f.getState_Layer())))throw Error('GPIO setup requires an empty reviewed copy');
const current=await eda.pcb_Drc.getCurrentRuleConfiguration(),nets=await eda.pcb_Drc.getNetRules();
const byNet=await eda.pcb_Drc.getNetByNetRules(),regions=await eda.pcb_Drc.getRegionRules();
const getDefault=table=>{
  const base=Object.values(table).filter(r=>r.isSetDefault===true);
  if(table[tag]||base.length!==1||base[0].unit!=='mm')throw Error('Unsupported or existing GPIO rule');
  return {...JSON.parse(JSON.stringify(base[0])),editName:tag,isSetDefault:false};
};
if(!current?.config||!Array.isArray(nets)||nets.length!==a.netCount||!byNet||Object.values(byNet).some(r=>!Array.isArray(r)||r.length)||regions.length||
  nets.some(r=>r.type!=='net'||r.sub?.length||r.Track!=='default'||r['Safe Spacing']!=='default')||
  new Set(nets.map(r=>r.name)).size!==nets.length||nets.filter(r=>names.has(r.name)).length!==names.size)throw Error('Unexpected rule selectors');
const t=current.config.Physics.Track,g=current.config.Spacing['Safe Spacing'];
const trace=getDefault(t),space=getDefault(g);
if(space.row[1]!=='SMD Pad'||space.column[0]!=='Track'||space.row[0]!=='Track'||trace.form.status!==1||!space.tables['1'].status||
   Math.abs(trace.form.data['1'].minValue-.127)>.000004||Math.abs(space.tables['1'].content[1][0]-.152)>.000004)throw Error('Unexpected native defaults');
trace.form.data['1'].minValue=.10;
space.tables['1'].content[1][0]=.09;
t[tag]=trace;g[tag]=space;
for(const row of nets)if(names.has(row.name)){row.Track=tag;row['Safe Spacing']=tag;}
const result={pcbUuid:a.pcbUuid,started:false,configured:false,assigned:false,saved:false,ok:false};
try{
  if(Date.now()>=a.deadline||(await eda.dmt_Project.getCurrentProjectInfo())?.data?.[0]?.pcb?.uuid!==a.pcbUuid)throw Error('Stale GPIO target');
  result.started=true;
  result.configured=await eda.pcb_Drc.overwriteCurrentRuleConfiguration(current.config)===true;
  if(!result.configured)throw Error('Rule configuration rejected');
  const cfg=(await eda.pcb_Drc.getCurrentRuleConfiguration())?.config;
  if(!cfg?.Physics?.Track?.[tag]||!cfg.Spacing['Safe Spacing'][tag]||Date.now()>=a.deadline)throw Error('Missing rule definitions after write');
  result.assigned=await eda.pcb_Drc.overwriteNetRules(nets)===true;
  if(!result.assigned)throw Error('Rule assignment rejected');
  const after=await eda.pcb_Drc.getNetRules();
  if(after.length!==nets.length||new Set(after.map(r=>r.name)).size!==nets.length||after.some(r=>{
    const expected=names.has(r.name)?tag:'default';return r.Track!==expected||r['Safe Spacing']!==expected;
  }))throw Error('Rule assignment differs');
  result.saved=await eda.pcb_Document.save()===true;
  result.ok=result.saved;
}catch(e){result.error=String(e?.message||e);}
return result;
