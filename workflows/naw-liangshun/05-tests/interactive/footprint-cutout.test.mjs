import test from "node:test";
import assert from "node:assert/strict";
import {nativeFootprintBoundaries} from "../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-boundary.mjs";
import {copperBoundaryCheck} from "../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs";
import {brokenSignalNets} from "../../02-pcb-generator/assets/runtime/scripts/pcb-connectivity.mjs";
import {netConnectivity,connectivityReport} from "../../02-pcb-generator/assets/runtime/interactive/geometry.mjs";
import {applyGroundConnectivityProof,groundResultCounts} from "../../02-pcb-generator/assets/runtime/interactive/ground.mjs";
import {footprintPadCopperIslands,padCopperPolygon} from "../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-regions.mjs";
const outline={bbox:{x0:0,y0:0,x1:1000,y1:1000}};
const poly=(id,path)=>({type:"POLY",id,body:{layerId:11,path}});
function fixture({closed=true,angle=0,layerId=1,origin=[0,0],reverse=false}={}){
  const [ox,oy]=origin;
  let points=[[-120,-20],[120,-20],[120,20],[-120,20],[-120,-20]];
  if(reverse)points=points.reverse();
  points=points.map(([x,y])=>[x+ox,y+oy]);
  const records=[{type:"CANVAS",id:"canvas",body:{originX:ox,originY:oy}},poly("first",[...points[0],"L",...points[1]]),poly("rest",[...points[1],"L",...points.slice(2).flat()])];
  if(!closed)records[1].body.path[3]-=3.2854;
  return {docs:[{docType:"PCB",meta:{uuid:"pcb"},recs:[{type:"COMPONENT",id:"slot-part",body:{x:500,y:500,angle,layerId,attrs:{Designator:"MOD",Footprint:"fp"}}}]},
    {docType:"FOOTPRINT",meta:{uuid:"fp"},recs:records}]};
}
const line=(x1,y1,x2,y2,widthMil=8)=>({net:"N",layerId:1,widthMil,x1,y1,x2,y2});

test("closed slot rejects wholly internal trace/via and crossing copper, including required edge gap zero",()=>{
  const b=nativeFootprintBoundaries(fixture());assert.equal(b.ok,true,b.reason);assert.equal(b.regions[0].status,"CLOSED_CUTOUT");
  const oldObservation=structuredClone(b);delete oldObservation.regions;
  assert.equal(copperBoundaryCheck(outline,line(470,500,530,500),12,oldObservation).status,"FAIL");
  const staleMetadata={...b,regions:[]};assert.equal(copperBoundaryCheck(outline,line(470,500,530,500),12,staleMetadata).status,"FAIL");
  for(const required of [0,12])for(const object of [line(470,500,530,500),line(500,400,500,600),{net:"N",x:500,y:500,diameterMil:8}]){
    const c=copperBoundaryCheck(outline,object,required,b);assert.equal(c.status,"FAIL");assert.ok(c.footprintConflicts.some(f=>f.cutout));
  }
  assert.equal(copperBoundaryCheck(outline,line(470,464,530,464),12,b).status,"PASS");
  assert.equal(copperBoundaryCheck(outline,line(470,464.0002,530,464.0002),12,b).status,"FAIL");
});

test("slot region binds multiple records, reversed winding, rotation, bottom mirror and nonzero CANVAS origin",()=>{
  for(const reverse of [false,true])for(const angle of [0,90,270])for(const layerId of [1,2]){
    const b=nativeFootprintBoundaries(fixture({reverse,angle,layerId,origin:[137.7857,-55]}));
    assert.equal(b.ok,true,b.reason);assert.equal(b.regions[0].status,"CLOSED_CUTOUT");
    assert.equal(copperBoundaryCheck(outline,line(495,500,505,500),0,b).status,"FAIL");
    assert.equal(copperBoundaryCheck(outline,line(100,100,200,100),12,b).status,"PASS");
  }
});

test("an open slot gap is never silently closed or allowed inside its unresolved material region",()=>{
  const raw=fixture({closed:false}),b=nativeFootprintBoundaries(raw);assert.equal(b.ok,true,b.reason);
  assert.ok(b.regions.some(r=>r.status==="NOT_VERIFIED"));assert.ok(!b.regions.some(r=>r.status==="CLOSED_CUTOUT"));
  const result=copperBoundaryCheck(outline,line(470,500,530,500),12,b);
  assert.equal(result.status,"FAIL");assert.match(result.reason,/未验证/);
  assert.equal(copperBoundaryCheck(outline,line(100,100,200,100),12,b).status,"PASS");
});

test("duplicate, crossing and branched mechanical outlines fail closed",()=>{
  for(const mutate of [r=>r.docs[1].recs.push(poly("duplicate",[-120,-20,"L",120,-20])),
    r=>r.docs[1].recs.push(poly("overlap",[-120,-20,"L",0,-20])),
    r=>r.docs[1].recs.push(poly("cross",[0,-40,"L",0,40])),
    r=>r.docs[1].recs.push(poly("branch",[-120,-20,"L",-160,-20]))]){
    const raw=fixture();mutate(raw);assert.equal(nativeFootprintBoundaries(raw).ok,false);
  }
});

function boardForBridge(boundaries){return {footprintBoundaries:boundaries,components:[{ref:"MOD",pads:[{padNumber:"1",net:"N",x:500,y:500,w:60,h:200,shape:"RECT",rotationDeg:0,layerId:1}]},
  {ref:"A",pads:[{padNumber:"1",net:"N",x:500,y:360,w:40,h:40,rotationDeg:0,layerId:1}]},
  {ref:"B",pads:[{padNumber:"1",net:"N",x:500,y:640,w:40,h:40,rotationDeg:0,layerId:1}]}],
  lines:[line(500,360,500,430),line(500,570,500,640)],vias:[]};}

test("a pad crossing a cutout cannot bridge the separated copper islands in new or native connectivity",()=>{
  const raw=fixture(),b=nativeFootprintBoundaries(raw),board=boardForBridge(b),without=structuredClone(board);delete without.footprintBoundaries;
  assert.equal(netConnectivity(without,"N").connected,true);
  const result=netConnectivity(board,"N");assert.equal(result.connected,false);assert.equal(result.groupCount,2);assert.equal(result.copperIslandCount,4);
  assert.equal(result.requiresCopperIslandProof,true);assert.equal(result.splitPads[0].islands,2);
  const report=connectivityReport(board);assert.equal(report.nets[0].status,"UNCONNECTED");assert.equal(report.totals.unconnected,1);assert.equal(report.totals.connected,0);
  const nativeResult=brokenSignalNets(nativeBoard(board));assert.equal(nativeResult[0].status,undefined);assert.equal(nativeResult[0].islands,2);
  assert.equal(nativeResult[0].groups.flat().filter(p=>p.includes('copper-island')).length,2);
});

test("split copper survives a ground DRC proof and remains unconnected for a single logical pin",()=>{
  const board=boardForBridge(nativeFootprintBoundaries(fixture()));
  for(const c of board.components)for(const p of c.pads)p.net="GND";
  const report=connectivityReport(board),proved=applyGroundConnectivityProof(report,{status:"PASS",net:"GND"});
  assert.equal(proved.nets[0].status,"UNCONNECTED");assert.equal(proved.nets[0].requiresCopperIslandProof,true);
  const counts=groundResultCounts(board,"GND",{checked:true,total:0},{status:"PASS"});
  assert.equal(counts.requiresCopperIslandProof,true);assert.equal(counts.modelUnprovenPads,3);
  board.components=board.components.slice(0,1);board.lines=[];const single=connectivityReport(board);
  assert.equal(single.nets[0].status,"UNCONNECTED");assert.equal(single.totals.singlePin,0);
});

function nativeBoard(board){return {footprintBoundaries:board.footprintBoundaries,pads:board.components.flatMap(c=>c.pads.map(p=>({k:c.ref+"."+p.padNumber,ref:c.ref,num:p.padNumber,net:p.net,x:p.x,y:p.y,hw:p.w/2,hh:p.h/2,ang:p.rotationDeg,shape:p.shape,layer:p.layerId}))),
  lines:board.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil})),vias:board.vias.map(v=>({...v,diameter:v.diameterMil}))};}

test("an external bypass connects both retained islands; only one side connected is insufficient",()=>{
  const board=boardForBridge(nativeFootprintBoundaries(fixture()));
  board.lines=[line(500,360,500,430)];assert.equal(netConnectivity(board,"N").connected,false);
  board.lines.push(line(500,570,500,640),line(500,360,700,360),line(700,360,700,640),line(700,640,500,640));
  assert.equal(netConnectivity(board,"N").connected,true);assert.deepEqual(brokenSignalNets(nativeBoard(board)),[]);
});

test("pad-center, slot-contained and slot-crossing traces or vias cannot join retained islands",()=>{
  const board=boardForBridge(nativeFootprintBoundaries(fixture()));
  for(const extra of [line(500,430,500,570),line(490,500,510,500),line(500,430,500,500)]){
    const b={...board,lines:[...board.lines,extra],vias:[{net:'N',x:500,y:500,diameterMil:12}]};
    assert.equal(netConnectivity(b,"N").connected,false);assert.equal(brokenSignalNets(nativeBoard(b))[0].islands,2);
  }
});

test("open, nonaligned or unproven copper shape remains NOT_VERIFIED",()=>{
  for(const b of [boardForBridge(nativeFootprintBoundaries(fixture({closed:false}))),boardForBridge(nativeFootprintBoundaries(fixture()))]){
    if(b.footprintBoundaries.regions[0].status==='CLOSED_CUTOUT')b.components[0].pads[0].rotationDeg=45;
    assert.equal(netConnectivity(b,'N').status,'NOT_VERIFIED');assert.equal(brokenSignalNets(nativeBoard(b))[0].status,'NOT_VERIFIED');
  }
  const b=boardForBridge(nativeFootprintBoundaries(fixture()));b.components[0].pads[0].shape='ELLIPSE';
  assert.equal(netConnectivity(b,'N').status,'NOT_VERIFIED');assert.equal(brokenSignalNets(nativeBoard(b))[0].status,'NOT_VERIFIED');
  b.components[0].pads[0].shape='RECT';b.components[0].pads[0].through=true;
  assert.equal(netConnectivity(b,'N').status,'NOT_VERIFIED');
  const internal=boardForBridge(nativeFootprintBoundaries(fixture({closed:false})));
  internal.components=internal.components.slice(0,1);Object.assign(internal.components[0].pads[0],{w:10,h:10});
  assert.equal(netConnectivity(internal,'N').status,'NOT_VERIFIED');
});

test("island decomposition preserves area and transforms through rotation, bottom mirror and CANVAS origin",()=>{
  const area=p=>Math.abs(p.reduce((sum,a,i)=>{const b=p[(i+1)%p.length];return sum+a[0]*b[1]-a[1]*b[0];},0)/2);
  for(const angle of [0,37,90,270])for(const layerId of [1,2]){
    const boundaries=nativeFootprintBoundaries(fixture({angle,layerId,origin:[137.7857,-55],reverse:true}));
    const polygon=padCopperPolygon({x:500,y:500,w:60,h:200,rotationDeg:angle});
    const r=footprintPadCopperIslands(boundaries,polygon);assert.equal(r.status,'PASS');assert.equal(r.islands.length,2);
    assert.ok(Math.abs(r.islands.flatMap(i=>i.polygons).reduce((n,p)=>n+area(p),0)-9600)<1e-5);
  }
});

test("a cutout fully within a pad leaves one connected ring with an excluded center",()=>{
  const b=nativeFootprintBoundaries(fixture()),polygon=padCopperPolygon({x:500,y:500,w:300,h:200,rotationDeg:0});
  const r=footprintPadCopperIslands(b,polygon);assert.equal(r.status,'PASS');assert.equal(r.islands.length,1);assert.equal(r.trimmed,true);
});

test("uncut pads stay connectable and do not acquire mechanical uncertainty",()=>{
  const board=boardForBridge(nativeFootprintBoundaries(fixture()));
  board.components[0].pads[0].y=700;board.lines=[line(500,360,500,700),line(500,700,500,640)];
  assert.equal(netConnectivity(board,"N").status,undefined);
});
