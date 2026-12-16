/** Cold SCH/PCB pin comparison. Protel2 omits singleton nets; only fresh JLCEDA
 * SCH export plus actual cold PCB pads may supply those missing entries. */
import {parseProtel2} from '../../scripts/p2-lib.mjs';
import {parseJlcNetlist} from './jlc-netlist.mjs';
const requireTrue=(ok,message)=>{if(!ok)throw Error(message);};
export function coldNetlistModels(v){
  requireTrue(v.netlist&&v.pcbNetlist&&!v.netlistErr&&!v.pcbNetlistErr,'冷开网表数据缺失');
  const sch=parseProtel2(v.netlist),pcb=parseProtel2(v.pcbNetlist),supplemented=[];
  if(v.jlcNetlist){
    const native=parseJlcNetlist(v.jlcNetlist),nativeOf=new Map(native.nets.flatMap(n=>n.pins.map(p=>[p,n.name])));
    for(const [pin,net]of sch.netOf)requireTrue(nativeOf.get(pin)===net,'两份冷开SCH网表矛盾: '+pin);
    requireTrue(native.components.length===sch.refs.size&&native.components.every(c=>sch.refs.has(c.ref)),'两份冷开SCH位号不一致');
    for(const n of native.nets){
      if(n.pins.length!==1){requireTrue(n.pins.every(p=>sch.netOf.get(p)===n.name),'Protel2遗漏多端网络: '+n.name);continue;}
      const pin=n.pins[0],k=pin.replace('.',':');
      requireTrue(!sch.netOf.has(pin)||sch.netOf.get(pin)===n.name,'SCH单端网络矛盾: '+pin);
      const pads=v.pcb?.geometry?.pads?.filter(p=>p.k===k);
      requireTrue(pads?.length&&pads.every(p=>p.net===n.name),'冷开PCB单端焊盘缺失或网络不符: '+pin);
      requireTrue(!pcb.netOf.has(pin)||pcb.netOf.get(pin)===n.name,'PCB单端网表矛盾: '+pin);
      // No network intent is copied into the PCB: the actual pad is the proof.
      if(!sch.netOf.has(pin)||!pcb.netOf.has(pin))supplemented.push({pin,net:n.name,evidence:'COLD_JLCEDA_SCH_AND_ACTUAL_PCB_PAD'});
      sch.netOf.set(pin,n.name);pcb.netOf.set(pin,pads[0].net);
    }
  }
  return {sch,pcb,supplemented};
}
export function checkColdNetlists(v,circuit){
  const layoutOnly=circuit.pcb?.layoutOnly===true,{sch,pcb,supplemented}=coldNetlistModels(v),expected=new Set(circuit.expectGroups.filter(g=>!layoutOnly||g.pins.length>1).flatMap(g=>g.pins));
  requireTrue((layoutOnly||sch.netOf.size===expected.size&&pcb.netOf.size===expected.size)&&[...expected].every(p=>sch.netOf.has(p)&&pcb.netOf.get(p)===sch.netOf.get(p)),'设计/SCH/PCB逐pin集合或网络不一致');
  const refs=circuit.components.map(c=>c.ref);requireTrue([sch,pcb].every(m=>m.refs.size===refs.length&&refs.every(r=>m.refs.has(r))),'网表位号集合不一致');
  const nets=new Set(),groups=[];
  for(const g of circuit.expectGroups){
    if(layoutOnly&&g.pins.length===1&&(!sch.netOf.has(g.pins[0])||!pcb.netOf.has(g.pins[0]))){groups.push({name:g.name,pins:g.pins,status:'SINGLE_PIN_NOT_VERIFIED'});continue;}
    const n=sch.netOf.get(g.pins[0]);requireTrue(n&&g.pins.every(p=>sch.netOf.get(p)===n&&pcb.netOf.get(p)===n)&&!nets.has(n)&&(g.exactNet!==undefined?g.exactNet===n:/^\$\d*N\d+$/i.test(g.name)||n===g.name),'设计网络验收失败: '+g.name);
    nets.add(n);groups.push({name:g.name,actualNet:n,pins:g.pins});
  }
  return {pins:expected.size,nets:nets.size,groups,allPinsIdentical:!groups.some(g=>g.status==='SINGLE_PIN_NOT_VERIFIED'),singletonReadback:supplemented};
}
