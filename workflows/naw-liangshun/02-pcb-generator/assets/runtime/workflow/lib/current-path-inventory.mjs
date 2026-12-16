import {isConnectorComponent} from './component-roles.mjs';

/** Source pin functions identify load paths even when references and nets are renamed.
 * This inventory asks for a width review; it never infers operating current from a device maximum. */
export function currentPathInventory(enet, pcb={}) {
  if(enet?.version!=='2.0.0'||!enet.components||Array.isArray(enet.components))
    throw Error('Current-path inventory requires JLCEDA 2.0.0 pin metadata');
  const components=Object.values(enet.components).filter(c=>c.props?.['Convert to PCB']!=='no').map(c=>({
    ref:c.props?.Designator,part:c.props?.['Manufacturer Part']||c.props?.DeviceName||c.props?.Name,
    footprint:c.props?.FootprintName,loadDescription:[c.props?.['Manufacturer Part'],c.props?.DeviceName,c.props?.Description,c.props?.Type,
      c.props?.['Driver Circuitry'],c.props?.Technology,c.props?.FootprintName].filter(Boolean).join(' '),
    pins:Object.values(c.pinInfoMap||{}).map(p=>({number:String(p.number??p.props?.['Pin Number']??''),
      name:String(p.name||'').trim().toUpperCase(),net:p.net||''}))}));
  const loadRefs=new Set(components.filter(c=>/BUZZER|SPEAKER|BUZ[-_ ]|蜂鸣器|扬声器|电磁式/i.test(c.loadDescription)).map(c=>c.ref));
  const byNet=new Map();
  for(const c of components)for(const p of c.pins)if(p.net){if(!byNet.has(p.net))byNet.set(p.net,[]);
    byNet.get(p.net).push({pin:c.ref+'.'+p.number,pinName:p.name,ref:c.ref,part:c.part,connector:isConnectorComponent(c)});}
  const rows=new Map();
  const add=(net,role,source)=>{if(!net)return;if(!rows.has(net))rows.set(net,{net,roles:[],sources:[],endpoints:byNet.get(net)||[]});
    const row=rows.get(net);if(!row.roles.includes(role))row.roles.push(role);row.sources.push(source);};
  for(const c of components){
    const pin=n=>c.pins.find(p=>p.name===n);
    if(pin('G')&&pin('D')&&pin('S')){
      const d=pin('D'),s=pin('S');
      const external=(byNet.get(d.net)||[]).filter(p=>p.connector&&p.ref!==c.ref);
      if(external.length)add(d.net,'switched-load',{ref:c.ref,pad:c.ref+'.'+d.number,
        reason:'Named MOSFET drain shares a net with an external connector; gate is excluded',confidence:'topology-review'});
      // Return copper must be reviewed separately even when it is a shared ground pour.
      if(external.length)add(s.net,'load-return',{ref:c.ref,pad:c.ref+'.'+s.number,reason:'Source of the identified load switch',confidence:'topology-review'});
    }
    if(pin('B')&&pin('C')&&pin('E')){
      const collector=pin('C'),emitter=pin('E');
      const load=(byNet.get(collector.net)||[]).some(p=>p.ref!==c.ref&&(p.connector||loadRefs.has(p.ref)));
      if(load){
        add(collector.net,'switched-load',{ref:c.ref,pad:c.ref+'.'+collector.number,
          reason:'Named BJT collector reaches an external connector or identified load; base is excluded',confidence:'topology-review'});
        add(emitter.net,'load-switch-emitter',{ref:c.ref,pad:c.ref+'.'+emitter.number,
          reason:'Emitter current path of the identified BJT load switch; polarity and operating current are not inferred',confidence:'topology-review'});
      }
    }
    for(const p of c.pins){
      const external=(byNet.get(p.net)||[]).some(q=>q.connector&&q.ref!==c.ref);
      if(/^(?:(OA|OB|OUT|AOUT|BOUT)[12]|FO|BO)$/.test(p.name)&&external)
        add(p.net,'driver-output',{ref:c.ref,pad:c.ref+'.'+p.number,reason:'Named driver output reaches connector',confidence:'topology-review'});
      if(/^(?:SPK|SPKOUT)[+-]$/.test(p.name)&&external
        &&pin(p.name.slice(0,-1)+(p.name.endsWith('+')?'-':'+')))
        add(p.net,'speaker-output',{ref:c.ref,pad:c.ref+'.'+p.number,
          reason:'Paired named speaker output reaches connector; neither output is inferred to be ground',confidence:'topology-review'});
      if(/^BR[AB]$/.test(p.name))add(p.net,'current-sense-return',{ref:c.ref,pad:c.ref+'.'+p.number,
        reason:'Bridge sense endpoint; review shunt power and Kelvin/return geometry',confidence:'topology-review'});
      if(['PH','SW','LX'].includes(p.name))add(p.net,'switching-power-node',{ref:c.ref,pad:c.ref+'.'+p.number,
        reason:'Named switching node; review loop, width, and EMI rather than signal default',confidence:'topology-review'});
    }
  }
  for(const item of pcb.powerNets||[])add(typeof item==='string'?item:item.name,'declared-power',{reason:'Project power declaration',confidence:'declared'});
  const paths=[...rows.values()].map(row=>{const declaration=(pcb.powerNets||[]).find(p=>(typeof p==='string'?p:p.name)===row.net);
    const ground=(pcb.groundNets||[]).includes(row.net)||pcb.netRoles?.[row.net]==='ground';
    return {...row,widthMil:typeof declaration==='object'?declaration.widthMil:null,
      status:ground?'RETURN_COPPER_REVIEW':declaration?'DECLARED_WIDTH_CURRENT_NOT_VERIFIED':'POWER_WIDTH_REVIEW_REQUIRED',
      currentCapacity:'NOT_VERIFIED'};});
  return {schema:'pcb-current-path-inventory/v1',paths,
    unresolved:paths.filter(p=>p.status==='POWER_WIDTH_REVIEW_REQUIRED').map(p=>p.net),
    scope:'Functional topology candidates only. No operating current, temperature, protection or thermal acceptance is inferred.'};
}
