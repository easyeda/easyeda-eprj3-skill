import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSimpleOutline,outlinePointInset,outlineSegmentInset,outlinePolygonInset,outlineBoxInset,sameSimpleOutline} from '../pcb-simple-outline.mjs';
import {copperBoundaryCheck,rectangularCopperOutline,nativeCopperOutline,routingCopperOutline} from '../pcb-copper-boundary.mjs';

const pathOf=points=>[...points[0],'L',...points.slice(1).flat(),...points[0]];
const points=[[0,0],[1000,0],[1000,1000],[600,1000],[600,400],[400,400],[400,1000],[0,1000]];
const outline={path:pathOf(points),bbox:{x0:0,y0:0,x1:1000,y1:1000},count:1,closed:true};
const line=(x1,y1,x2,y2,widthMil=8)=>({x1,y1,x2,y2,widthMil});
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-7,`${actual} != ${expected}`);

test('simple outline retains the complete notch while rectangle compatibility remains strict',()=>{
  const parsed=parseSimpleOutline(outline);assert.equal(parsed.ok,true);assert.equal(parsed.rectangular,false);
  assert.equal(parsed.points.length,8);assert.equal(parsed.segments.length,8);assert.equal(rectangularCopperOutline(outline).ok,false);
  assert.equal(parseSimpleOutline(parsed),parsed);assert.throws(()=>{parsed.points[0][0]=99;},TypeError);
  assert.equal(parseSimpleOutline({bbox:outline.bbox}).rectangular,true);
  assert.equal(rectangularCopperOutline({path:pathOf([[0,0],[1000,0],[1000,1000],[0,1000]]),bbox:outline.bbox}).ok,true);
});

test('curve, open ring, holes, malformed command and untrusted bbox inputs fail closed',()=>{
  const invalid=[null,{...outline,count:2},{...outline,count:0},{...outline,closed:false},{...outline,error:'unreadable'},
    {bbox:outline.bbox,reader:'native'},{bbox:outline.bbox,id:'native'},
    {...outline,bbox:{...outline.bbox,x1:999}},{path:outline.path.slice(0,-2)},
    {path:[outline.path,outline.path]},{path:[0,0,'ARC',1000,0,1000,1000,0,1000,0,0]},
    {path:[0,'L',0,1000,0,1000,1000,0,1000,0,0]},{path:[...outline.path,'L']},
    {path:[0,0,'L','L',1000,0,1000,1000,0,1000,0,0]},
    {path:[0,0,'L',Infinity,0,1000,1000,0,0]}];
  for(const candidate of invalid)assert.equal(parseSimpleOutline(candidate).ok,false,JSON.stringify(candidate));
});

test('self crossing, self touching, repeated vertices and retraced adjacent edges are rejected',()=>{
  const invalid=[[[0,0],[100,100],[100,0],[0,100]],
    [[0,0],[100,0],[100,100],[50,0],[0,100]],
    [[0,0],[100,0],[100,100],[50,50],[100,0],[0,100]],
    [[0,0],[100,0],[50,0],[50,100],[0,100]],
    [[0,0],[100,0],[100,0],[100,100],[0,100]],
    [[0,0],[50,0],[100,0]]];
  for(const p of invalid)assert.equal(parseSimpleOutline(pathOf(p)).ok,false);
  assert.equal(parseSimpleOutline(pathOf([[0,0],[50,0],[100,0],[100,100],[0,100]])).ok,true);
});

test('point containment distinguishes the notch from the enclosing bounds',()=>{
  near(outlinePointInset(outline,200,700),200);
  near(outlinePointInset(outline,500,700),-100);
  near(outlinePointInset(outline,400,700),0);
  assert.ok(outlinePointInset(outline,500,1100)<0);
  assert.equal(outlinePointInset(outline,NaN,0),null);
});

test('full segment containment rejects two inside endpoints bridged across a concave notch',()=>{
  const crossing=line(200,700,800,700);
  assert.ok(outlinePointInset(outline,crossing.x1,crossing.y1)>0&&outlinePointInset(outline,crossing.x2,crossing.y2)>0);
  assert.ok(outlineSegmentInset(outline,crossing)<0);
  assert.equal(copperBoundaryCheck(outline,crossing,0).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,line(450,700,550,700),0).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,line(200,300,800,300),12).status,'PASS');
});

test('capsule radius and via copper radius are deducted at inward edges and exact clearance is retained',()=>{
  near(outlineSegmentInset(outline,line(200,384,800,384),4),12);
  assert.equal(copperBoundaryCheck(outline,line(200,384,800,384),12).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,line(200,384.0001,800,384.0001),12).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,{x:500,y:376,diameterMil:24},12).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,{x:500,y:376.0001,diameterMil:24},12).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,{x:500,y:700,diameterMil:24},0).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,{x:388,y:384,diameterMil:16},12).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,{x:388,y:384.0001,diameterMil:16},12).status,'FAIL');
});

test('a box whose four corners are on-board still cannot span the notch',()=>{
  const box={x0:200,y0:300,x1:800,y1:700};
  for(const [x,y] of [[200,300],[800,300],[800,700],[200,700]])assert.ok(outlinePointInset(outline,x,y)>0);
  assert.ok(outlineBoxInset(outline,box)<0);
  near(outlineBoxInset(outline,{x0:100,y0:100,x1:300,y1:900}),100);
  near(outlinePolygonInset(outline,[{x:100,y:100},{x:300,y:100},{x:300,y:900},{x:100,y:900}]),100);
  assert.equal(outlineBoxInset(outline,{x0:100,y0:100,x1:100,y1:200}),null);
  assert.equal(outlinePolygonInset(outline,[[100,100],[300,300],[300,100],[100,300]]),null);
});

test('segment containment agrees with independent rectangle-minus-notch interval algebra',()=>{
  const parsed=parseSimpleOutline(outline),axis=[-100,0,100,400,500,600,900,1000,1100];
  const inOuter=p=>p[0]>=0&&p[0]<=1000&&p[1]>=0&&p[1]<=1000;
  const interval=(a,b,low,high)=>{
    if(a===b)return a>low&&a<high?[-Infinity,Infinity]:null;
    const ts=[(low-a)/(b-a),(high-a)/(b-a)];return [Math.min(...ts),Math.max(...ts)];
  };
  const expected=(a,b)=>{
    if(!inOuter(a)||!inOuter(b))return false;
    const x=interval(a[0],b[0],400,600),y=interval(a[1],b[1],400,Infinity);
    return !x||!y||Math.max(0,x[0],y[0])>=Math.min(1,x[1],y[1]);
  };
  const samples=axis.flatMap(x=>axis.map(y=>[x,y]));
  for(const a of samples)for(const b of samples){
    const actual=outlineSegmentInset(parsed,line(...a,...b));
    assert.equal(actual>=0,expected(a,b),JSON.stringify({a,b,actual}));
  }
});

test('boundary contact is allowed only for the complete zero-clearance shape',()=>{
  near(outlineSegmentInset(outline,line(400,400,600,400),0),0);
  near(outlineBoxInset(outline,{x0:100,y0:100,x1:400,y1:800}),0);
  assert.equal(copperBoundaryCheck(outline,line(400,400,600,400),0).status,'FAIL');
  assert.equal(copperBoundaryCheck(outline,line(200,396,800,396),0).status,'PASS');
  assert.ok(outlineSegmentInset(outline,line(400,500,600,500))<0);
});

test('a very thin notch is partitioned by real intersections, not a fixed sample step',()=>{
  const thin=pathOf([[0,0],[1000,0],[1000,1000],[500.0005,1000],[500.0005,400],[500,400],[500,1000],[0,1000]]);
  assert.equal(parseSimpleOutline(thin).ok,true);
  assert.ok(outlineSegmentInset(thin,line(100,800,900,800))<0);
  assert.ok(outlinePolygonInset(thin,[[100,300],[900,300],[900,900],[100,900]])<0);
});

test('non-axis straight edges and sharp corners use actual geometric distance',()=>{
  const triangle=pathOf([[0,0],[1000,0],[500,1000]]);
  assert.equal(parseSimpleOutline(triangle).ok,true);assert.equal(rectangularCopperOutline({path:triangle}).ok,false);
  near(outlinePointInset(triangle,500,500),500/Math.sqrt(5));
  assert.equal(copperBoundaryCheck({path:triangle},{x:500,y:990,diameterMil:20},0).status,'FAIL');
  assert.equal(copperBoundaryCheck({path:triangle},line(300,200,700,200),12).status,'PASS');
});

test('reversing or cycling the ring and translating all geometry preserve containment',()=>{
  const ring=points.slice(3).concat(points.slice(0,3));
  for(const p of [ring,[...ring].reverse()])assert.equal(sameSimpleOutline(outline,pathOf(p)),true);
  const shifts=[[0,0],[23000,-17000],[-9000,27000]];
  for(const [dx,dy] of shifts)for(const p of [points,[...points].reverse()]){
    const moved=pathOf(p.map(([x,y])=>[x+dx,y+dy]));
    near(outlinePointInset(moved,500+dx,700+dy),-100);
    assert.ok(outlineSegmentInset(moved,line(200+dx,700+dy,800+dx,700+dy))<0);
    near(outlineBoxInset(moved,{x0:100+dx,y0:100+dy,x1:300+dx,y1:900+dy}),100);
  }
  assert.equal(sameSimpleOutline(outline,pathOf(points.map(([x,y])=>[x+10,y]))),false);
});

test('equivalent collinear segmentation is accepted but changed notches remain distinct',()=>{
  const split=[points[0],[500,0],...points.slice(1)];assert.equal(sameSimpleOutline(outline,pathOf(split)),true);
  const changed=points.map(p=>[...p]);changed[4][1]+=10;assert.equal(sameSimpleOutline(outline,pathOf(changed)),false);
  assert.equal(sameSimpleOutline(outline,{path:[0,0,'ARC',1000,1000,0,0]}),false);
});

test('native and router adapters preserve a real notch and reject extra or unordered boundaries',()=>{
  const raw={docs:[{docType:'PCB',recs:[{type:'POLY',id:'outline',body:{layerId:11,path:outline.path}}]}]};
  const actual=nativeCopperOutline(raw);assert.equal(parseSimpleOutline(actual).ok,true);assert.ok(outlinePointInset(actual,500,700)<0);
  const parsed=parseSimpleOutline(outline),args={outlineSegs:parsed.segments,bounds:{minX:0,maxX:1000,minY:0,maxY:1000}};
  assert.equal(sameSimpleOutline(outline,routingCopperOutline(args)),true);
  assert.equal(sameSimpleOutline(outline,routingCopperOutline({...args,outlineSegs:parsed.segments.map(s=>[s.x1,s.y1,s.x2,s.y2])})),true);
  assert.equal(parseSimpleOutline(routingCopperOutline({...args,outlineSegs:{}})).ok,false);
  assert.equal(parseSimpleOutline(routingCopperOutline({...args,outline:null})).ok,false);
  assert.equal(parseSimpleOutline(routingCopperOutline({...args,outlineSegs:[...parsed.segments].reverse()})).ok,false);
  raw.docs[0].recs.push({type:'POLY',id:'hole',body:{layerId:11,path:pathOf([[10,10],[20,10],[20,20],[10,20]])}});
  assert.equal(parseSimpleOutline(nativeCopperOutline(raw)).ok,false);
});
