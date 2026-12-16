import test from 'node:test';
import assert from 'node:assert/strict';
import {routingSupportRevision} from '../../02-pcb-generator/assets/runtime/interactive/routing-input.mjs';
function fixture(){
 const source={components:[{ref:'IC78'},{ref:'PORT94'}],nets:[{name:'RETURN',pins:['IC78.1','PORT94.1']},{name:'SUPPLY',pins:['IC78.2','PORT94.2']},{name:'DATA',pins:['IC78.3','PORT94.3']}],pcb:{}};
 const constraints={pcb:{layers:4,edgeClearanceMil:16,groundNets:['RETURN'],netRoles:{RETURN:'ground',SUPPLY:'power'},powerNets:[{name:'SUPPLY',widthMil:24}]}};
 const board={copperLayers:4,readIntegrity:{complete:true},components:[{ref:'IC78',pads:[{padNumber:'1',net:'RETURN'},{padNumber:'2',net:'SUPPLY'},{padNumber:'3',net:'DATA'}]},
  {ref:'PORT94',pads:[{padNumber:'1',net:'RETURN'},{padNumber:'2',net:'SUPPLY'},{padNumber:'3',net:'DATA'}]}],nativeViaRules:{supported:true,diameterMinMil:20,diameterMaxMil:100,holeMinMil:12,holeMaxMil:60}};
 const request={schema:'pcb-routing-support-revision/v1',gndByPour:true,groundNets:['RETURN'],groundAccess:false,groundPour:{net:'RETURN',layers:[1,2,15,16],insetMil:16,viaDiameterMil:24,viaHoleMil:12,
  accessWidthMil:8,minExtensionMil:10,maxExtensionMil:80,stepMil:5,accessVias:'none'},finishing:{teardrops:true,maxFills:512}};
 return {source,constraints,board,request};
}
const apply=f=>routingSupportRevision(f.constraints,f.source,f.board,f.request);
test('missing routing support is added without modifying prior input or electrical widths',()=>{
 const f=fixture(),before=structuredClone(f),next=apply(f);assert.deepEqual(f,before);
 assert.deepEqual(next.pcb.powerNets,f.constraints.pcb.powerNets);assert.deepEqual(next.pcb.netRoles,f.constraints.pcb.netRoles);
 assert.deepEqual(next.pcb.groundPour.layers,[1,2,15,16]);assert.equal(next.pcb.finishing.maxFills,512);
 assert.equal(next.pcb.groundAccess,false);
});
for(const [name,change]of [
 ['partial layer list',f=>{f.request.groundPour.layers=[1,2];}],
 ['duplicate layer',f=>{f.request.groundPour.layers=[1,2,15,15];}],
 ['different ground',f=>{f.request.groundNets=['OTHER'];}],
 ['routed ground',f=>{f.constraints.pcb.gndByPour=false;}],
 ['multiple independent grounds',f=>{f.constraints.pcb.groundNets.push('OTHER');}],
 ['smaller native land',f=>{f.request.groundPour.viaDiameterMil=19;}],
 ['smaller native drill',f=>{f.request.groundPour.viaHoleMil=11;}],
 ['missing native rule',f=>{delete f.board.nativeViaRules;}],
 ['too small edge inset',f=>{f.request.groundPour.insetMil=15;}],
 ['narrow access',f=>{f.request.groundPour.accessWidthMil=7;}],
 ['unbounded search',f=>{f.request.groundPour.maxExtensionMil=1000;}],
 ['overwriting prior support',f=>{f.constraints.pcb.groundPour={net:'RETURN'};}],
 ['unexpected geometry',f=>{f.request.groundPour.outline=[];}],
 ['erasing an existing access reservation',f=>{f.constraints.pcb.groundAccess={widthMil:8};}],
 ['auto ground without reservations',f=>{f.request.groundPour.accessVias='auto';}],
 ['implicit in-pad fabrication permission',f=>{f.request.groundPour.inPadVias=true;}],
 ['silently disabling ground',f=>{f.request.gndByPour=false;}],
 ['invalid finish scope',f=>{f.request.finishing.maxFills=513;}],
 ['omitting finish',f=>{f.request.finishing.teardrops=false;}],
 ['extra field',f=>{f.request.netRoles={DATA:'power'};}],
 ['budget reset',f=>{f.request.budget={maxGeometryActions:1};}]
])test('routing support rejects '+name,()=>{const f=fixture();change(f);assert.throws(()=>apply(f));});
