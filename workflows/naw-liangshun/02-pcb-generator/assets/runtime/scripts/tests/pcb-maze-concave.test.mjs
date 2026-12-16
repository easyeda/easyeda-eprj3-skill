import test from 'node:test';
import assert from 'node:assert/strict';
import {Board,copperChangeFits,copperViaFits,pcbLocalCheck,pcbRoute} from '../p2-pcbmaze.mjs';
import {parseSimpleOutline,outlineSegmentInset} from '../pcb-simple-outline.mjs';
import {pcbRules} from '../pcb-rules.mjs';

const path=[0,0,'L',300,0,300,300,200,300,200,100,100,100,100,300,0,300,0,0];
const outline=parseSimpleOutline({path});
const outlineSegs=outline.segments;
const bounds={minX:0,minY:0,maxX:300,maxY:300};
const context={pads:[],lines:[],vias:[],outlineSegs};
const line=(x1,y1,x2,y2)=>({net:'N',layer:1,x1,y1,x2,y2,w:8});
const via=(x,y)=>({net:'N',x,y,diameter:pcbRules.viaDiameter,holeDiameter:pcbRules.viaHole});
const index=(board,x,y,layer=0)=>layer*board.plane+board.gy(y)*board.W+board.gx(x);

test('maze blocks the entire notch and keeps its copper and hole clearance on every layer',()=>{
  for(const grid of [1,2]){
    const board=new Board(0,0,300,300,outlineSegs,8,grid);
    board.paintEdge(bounds);
    for(let layer=0;layer<4;layer++){
      assert.equal(board.blkT[index(board,150,220,layer)],1);
      assert.equal(board.blkV[index(board,150,220,layer)],1);
      assert.equal(board.blkT[index(board,50,220,layer)],0);
      assert.equal(board.blkV[index(board,50,220,layer)],0);
      assert.equal(board.blkV[index(board,90,220,layer)],1);
    }
  }
});

test('local line and via gates reject copper far inside an exterior notch',()=>{
  assert.equal(copperChangeFits([line(125,220,175,220)],[],context),false);
  assert.equal(copperViaFits(via(150,220),context),false);
  assert.equal(copperChangeFits([line(30,220,70,220)],[],context),true);
  assert.equal(copperViaFits(via(50,220),context),true);
  const checked=pcbLocalCheck({...context,lines:[line(125,220,175,220)],vias:[via(150,260)]});
  assert.equal(checked.ok,false);
  assert.equal(checked.byType['clr-line-edge'],1);
  assert.equal(checked.byType['clr-via-edge'],1);
  assert.equal(checked.shorts,0);
  assert.equal(checked.boundaryEvidence.status,'FAIL');
});

test('route search and finishing go around the real notch with the requested width',()=>{
  const pads=[50,250].map((x,i)=>({k:`P${i}:1`,ref:`P${i}`,num:'1',net:'N',x,y:220,hw:8,hh:8,
    ang:0,layer:1,shape:'RECT',multi:true}));
  const args={pads,nets:[{name:'N',pins:pads.map(p=>p.k)}],outlineSegs,bounds,copperLayers:2,
    netWidths:{N:8},octilinear:true,maxRepairRounds:0};
  const routed=pcbRoute(args);
  assert.equal(routed.report.failed.length,0,JSON.stringify(routed.report.failed));
  assert.ok(routed.lines.length>2);
  assert.ok(routed.lines.every(l=>l.w===8&&outlineSegmentInset(outline,l,l.w/2)>=pcbRules.trackEdge-.005));
  assert.ok(routed.lines.some(l=>Math.min(l.y1,l.y2)<100));
  const checked=pcbLocalCheck({...args,...routed});
  assert.equal(checked.ok,true,JSON.stringify(checked));
  assert.equal(checked.boundaryEvidence.status,'PASS');
});

test('open and self-intersecting boundaries cannot authorize routing',()=>{
  for(const segments of [outlineSegs.slice(0,-1),
    [{x1:0,y1:0,x2:300,y2:300},{x1:300,y1:300,x2:0,y2:300},
      {x1:0,y1:300,x2:300,y2:0},{x1:300,y1:0,x2:0,y2:0}]]){
    const board=new Board(0,0,300,300,segments);
    assert.throws(()=>board.paintEdge(bounds),error=>error.code==='OUTLINE_NOT_VERIFIED');
    assert.equal(copperChangeFits([line(30,30,70,30)],[],{...context,outlineSegs:segments}),false);
    assert.equal(copperViaFits(via(50,30),{...context,outlineSegs:segments}),false);
    assert.equal(pcbLocalCheck({...context,outlineSegs:segments}).boundaryEvidence.status,'NOT_VERIFIED');
  }
});

test('omitted optional outline stays explicitly unverified in local-only checks',()=>{
  const checked=pcbLocalCheck({pads:[],lines:[],vias:[],outlineSegs:[]});
  assert.equal(checked.ok,true);
  assert.equal(checked.boundaryEvidence.status,'NOT_VERIFIED');
  const board=new Board(0,0,300,300,[]);
  board.paintEdge(bounds);
  assert.equal(board.boundaryEvidence.source,'explicit-rectangle');
  assert.equal(board.boundaryEvidence.scope,'routing-geometry-only');
});
