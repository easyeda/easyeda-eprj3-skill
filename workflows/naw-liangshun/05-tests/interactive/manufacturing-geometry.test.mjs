import test from 'node:test';
import assert from 'node:assert/strict';
import { manufacturingModel, verifyGerber, verifyPnp } from '../../02-pcb-generator/assets/runtime/interactive/manufacturing-files.mjs';
import { drillFromExcellon } from '../../02-pcb-generator/assets/runtime/interactive/manufacturing-geometry.mjs';

// Isolated synthetic data. These tests never create a native acceptance receipt.
const mm=.0254;
const concave=[[0,0],[12,0],[12,10],[0,10],[0,7],[3,7],[3,4],[0,4],[0,0]];
const edges=points=>points.slice(1).map((p,i)=>({x1:points[i][0],y1:points[i][1],x2:p[0],y2:p[1]}));
const commands=points=>points.map((p,i)=>`X${Math.round(p[0]*1e5)}Y${Math.round(p[1]*1e5)}D0${i?1:2}*`).join('\n');
const outline=(body=commands(concave),parameters='')=>'G04 Layer: BoardOutlineLayer*\n%TF.FileFunction,Profile,NP*%\n%FSLAX45Y45*%\n%MOMM*%\n%LPD*%\n%ADD10C,0.254*%\n'+parameters+'G01*\nD10*\n'+body+'\nM02*\n';
const drill=(body='X2.000Y3.000G85X3.000Y3.000',metadata=';TYPE=PLATED',width=.4)=>metadata+'\nM48\nMETRIC,LZ,0000.00000\nT01C'+width+'\n%\nG05\nG90\nT01\n'+body+'\nM30\n';
const slot={shape:'slot',x:2.5,y:3,x1:2,y1:3,x2:3,y2:3,width:.4,length:1.4,plated:true};
const base={components:[],copperLayers:[1,2],outlineSegments:edges(concave),holes:[slot]};
const checkOutline=(text,model=base)=>verifyGerber(new Map([['Gerber_BoardOutlineLayer.GKO',Buffer.from(text)]]),model).GERBER_BOARD_OUTLINE;
const checkDrill=(text,model=base)=>verifyGerber(new Map([['geometry.drl',Buffer.from(text)]]),model).DRILL_GEOMETRY;
const pass=result=>assert.equal(result.status,'PASS',result.reason);
const unverified=result=>assert.equal(result.status,'NOT_VERIFIED',JSON.stringify(result));

function sourceFixture({bottom=false,rotation=90,padAngle=0,offsetX=3,offsetY=2}={}){
  const p={layerId:12,num:'0',centerX:10,centerY:20,padAngle,padOffsetX:offsetX,padOffsetY:offsetY,
    relativeAngle:90,plated:true,hole:{holeType:'SLOT',width:60,height:20},defaultPad:{padType:'OVAL',width:70,height:30}};
  const b={x:200,y:200,angle:rotation,layerId:bottom?2:1,attrs:{Designator:'CONNECTOR-A',Device:'device',Footprint:'fp'}};
  const theta=rotation*Math.PI/180,localY=(bottom?-1:1)*p.centerY;
  const px=b.x+p.centerX*Math.cos(theta)-localY*Math.sin(theta),py=b.y+p.centerX*Math.sin(theta)+localY*Math.cos(theta);
  const observedPad={padNumber:'0',x:px,y:py,w:70,h:30,hw:35,hh:15,layerId:12,through:true,rotationDeg:rotation+(bottom?-padAngle:padAngle)};
  const raw={docs:[{docType:'PCB',meta:{uuid:'synthetic-pcb'},recs:[{type:'COMPONENT',id:'comp',body:b}]},
    {docType:'DEVICE',meta:{uuid:'device'},recs:[{type:'META',body:{attributes:{Value:'synthetic'}}}]},
    {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[{type:'META',body:{title:'SYNTHETIC_SLOT'}},{type:'PAD',id:'p0',body:p}]}],
    pads:[{id:'compp0',k:'CONNECTOR-A:0',ref:'CONNECTOR-A',num:'0',rx:px,ry:py,x:px,y:py,through:true,layer:12,hole:p.hole}],
    vias:[],lines:[],pours:[],solidFills:[],copperLayers:[1,2]};
  const board={components:[{componentId:'comp',ref:'CONNECTOR-A',x:b.x,y:b.y,rotationDeg:b.angle,layerId:b.layerId,pads:[observedPad]}],
    outline:{path:[...concave[0].map(v=>v/mm),'L',...concave.slice(1).flatMap(p=>p.map(v=>v/mm))]}};
  return {raw,board,pad:p,body:b};
}

test('manufacturing profile compares the complete concave boundary and rejects its bounding rectangle',()=>{
  pass(checkOutline(outline()));
  unverified(checkOutline(outline(commands([[0,0],[12,0],[12,10],[0,10],[0,0]]))));
  unverified(checkOutline(outline(commands(concave.map(p=>p[0]===3?[4,p[1]]:p)))));
});

test('profile permits collinear splits, reversed edge order, and modal X or Y coordinates',()=>{
  const split=[[0,0],[5,0],...concave.slice(1)];pass(checkOutline(outline(commands(split))));
  pass(checkOutline(outline(commands([...concave].reverse()))));
  const disordered=edges(concave).reverse().map(s=>commands([[s.x2,s.y2],[s.x1,s.y1]])).join('\n');
  pass(checkOutline(outline(disordered)));
  pass(checkOutline(outline('X0Y0D02*\nX1200000D01*\nY1000000D01*\nX0D01*\nY700000D01*\nX300000D01*\nY400000D01*\nX0D01*\nY0D01*')));
});

test('open or duplicate residual profile strokes never disappear during outline comparison',()=>{
  const full=commands(concave);
  for(const extra of ['X300001Y700001D02*\nX300001Y400001D01*','X0Y0D02*\nX1200000Y0D01*',
    commands([[5,5],[6,5],[6,6],[5,6],[5,5]])])unverified(checkOutline(outline(full+'\n'+extra)));
  unverified(checkOutline(outline(full.replace(/X0Y0D01\*$/,'X1Y0D01*'))));
});

test('profile topology rejects self-crossing, retraced, zero-length and multiple-ring boundaries',()=>{
  for(const points of [[[0,0],[10,10],[0,10],[10,0],[0,0]],[[0,0],[12,0],[6,0],[12,0],[12,10],[0,10],[0,0]],
    [[0,0],[0,0],...concave.slice(1)]])unverified(checkOutline(outline(commands(points)),{...base,outlineSegments:edges(points)}));
});

test('only explicit linear positive profile semantics and declared apertures are accepted',()=>{
  for(const parameters of ['%LPC*%\n','%TF.FilePolarity,Negative*%\n','%LR90*%\n','%LS2*%\n','%MIX1Y0*%\n','%SRX2Y1I20J0*%\n','%ADD11R,1X1*%\n'])
    unverified(checkOutline(outline(undefined,parameters)));
  for(const text of [outline().replace('Profile,NP','Copper,L1,Top'),outline().replace('%ADD10C,0.254*%',''),
    outline().replace('D10*','D11*'),outline().replace('G01*','G02*'),outline().replace('M02*','M02*\nM02*'),
    outline().replace('%MOMM*%','%MOMM*%\n%MOIN*%'),outline().replace('X0Y0D02*','X0D02*')])unverified(checkOutline(text));
});

test('manufacturing profile supports a straight slanted concavity and rejects curves',()=>{
  const points=[[0,0],[10,0],[10,10],[5,8],[2,10],[0,0]],model={...base,outlineSegments:edges(points)};
  pass(checkOutline(outline(commands(points)),model));
  unverified(checkOutline(outline(commands(points).replace('X1000000Y1000000D01*','G02X1000000Y1000000I0J1D01*')),model));
});

test('G85 slot checks width, total length, direction, center and plating as a slot',()=>{
  const result=checkDrill(drill());pass(result);assert.equal(result.slots,1);assert.equal(result.roundHoles,0);
  pass(checkDrill(drill('X3.000Y3.000G85X2.000Y3.000')));
  for(const text of [drill('X2.500Y2.500G85X2.500Y3.500'),drill('X2.000Y3.100G85X3.000Y3.100'),
    drill('X2.100Y3.000G85X2.900Y3.000'),drill(undefined,undefined,.5),drill('X2.500Y3.000')])unverified(checkDrill(text));
});

test('G85 remains incompatible with a declared round hole of the same center and diameter',()=>{
  const model={...base,holes:[{shape:'round',x:2.5,y:3,diameter:.4,plated:true}]};
  unverified(checkDrill(drill(),model));pass(checkDrill(drill('X2.500Y3.000'),model));
  unverified(checkDrill(drill('X2.500Y3.000G85X2.500Y3.000'),model));
});

test('XNC tool-down linear slots accept full and collinearly split paths',()=>{
  for(const body of ['G00X2.000Y3.000\nM15\nG01X3.000Y3.000\nM16',
    'G00X2.000Y3.000\nM15\nG01X2.500Y3.000\nG01X3.000Y3.000\nM16'])pass(checkDrill(drill(body,'; #@! TF.FileFunction,Plated,1,2,PTH,Rout')));
});

test('incomplete, bent, retraced, or tool-changing XNC slots remain unverified',()=>{
  for(const body of ['G00X2.000Y3.000\nM15\nG01X3.000Y3.000',
    'G00X2.000Y3.000\nG01X3.000Y3.000\nM16',
    'G00X2.000Y3.000\nM15\nG01X2.500Y3.100\nG01X3.000Y3.000\nM16',
    'G00X2.000Y3.000\nM15\nG01X3.500Y3.000\nG01X3.000Y3.000\nM16',
    'G00X2.000Y3.000\nM15\nT01\nG01X3.000Y3.000\nM16',
    'G00X2.000Y3.000\nM15\nG02X3.000Y3.000I0J1\nM16'])unverified(checkDrill(drill(body)));
});

test('plating requires explicit compatible native and export declarations, never filenames',()=>{
  for(const metadata of ['', ';TYPE=NON_PLATED',';TYPE=UNKNOWN',';TYPE=PLATED\n;TYPE=PLATED',
    ';TYPE=PLATED\n; #@! TF.FileFunction,NonPlated,1,2,NPTH',';TYPE=PLATED\n;Layer: NPTH_Through',
    '; #@! TF.FileFunction,Plated,1,4,PTH'])unverified(checkDrill(drill(undefined,metadata)));
  unverified(checkDrill(drill(),{...base,holes:[{...slot,plated:undefined}]}));
  const noMetadata=new Map([['Drill_PTH_Through.DRL',Buffer.from(drill(undefined,''))]]);
  unverified(verifyGerber(noMetadata,base).DRILL_GEOMETRY);
});

test('explicit nonplated slot declarations are preserved',()=>{
  for(const metadata of [';TYPE=NON_PLATED\n;Layer: NPTH_Through','; #@! TF.FileFunction,NonPlated,1,2,NPTH,Rout'])
    pass(checkDrill(drill(undefined,metadata),{...base,holes:[{...slot,plated:false}]}));
});

test('slot coordinates require complete units/format and unsupported drill commands fail closed',()=>{
  for(const text of [drill().replace('G90','G91'),drill().replace('METRIC,LZ,0000.00000','METRIC,LZ\nINCH,LZ'),
    drill().replace('X2.000Y3.000G85X3.000Y3.000','X200000Y300000G85X300000Y300000').replace(',0000.00000',''),
    drill().replace('M30','M30\nX1.000Y1.000'),drill().replace('T01C0.4','T01C0.4\nT1C0.5'),drill().replace('T01\nX','T02\nX')])unverified(checkDrill(text));
});

test('Excellon LZ retains leading zeros and TZ retains trailing zeros for explicit integer formats',()=>{
  const model={...base,holes:[{shape:'round',x:2,y:3,diameter:.4,plated:true}]};
  const lz=drill('X002Y003').replace('0000.00000','000.000');
  const tz=drill('X2000Y3000').replace('LZ,0000.00000','TZ,000.000');
  pass(checkDrill(lz,model));pass(checkDrill(tz,model));
  unverified(checkDrill(lz.replace('LZ','TZ'),model));unverified(checkDrill(tz.replace('TZ','LZ'),model));
  const negative={...model,holes:[{...model.holes[0],x:-2}]};
  pass(checkDrill(lz.replace('X002','X-002'),negative));pass(checkDrill(tz.replace('X2000','X-2000'),negative));
});

test('manufacturing model retains concave source outline and transformed offset slot geometry',()=>{
  const {raw,board}=sourceFixture(),model=manufacturingModel(raw,board),h=model.holes[0];
  assert.equal(model.outlineSegments.length,8);pass(checkOutline(outline(),model));
  assert.equal(h.shape,'slot');assert.equal(h.plated,true);assert.equal(h.sourceId,'compp0');
  assert.ok(Math.abs(h.x-178*mm)<1e-9);assert.ok(Math.abs(h.y-213*mm)<1e-9);
  assert.ok(Math.abs(h.width-20*mm)<1e-9);assert.ok(Math.abs(h.length-60*mm)<1e-9);
  assert.ok(Math.abs(h.y1-h.y2)<1e-9);assert.ok(Math.abs(h.x1-h.x2-40*mm)<1e-9);
});

test('manufacturing model uses bottom mirroring before rotation for hole center and axis',()=>{
  const {raw,board}=sourceFixture({bottom:true}),h=manufacturingModel(raw,board).holes[0];
  assert.ok(Math.abs(h.x-222*mm)<1e-9);assert.ok(Math.abs(h.y-213*mm)<1e-9);
  assert.ok(Math.abs(h.y1-h.y2)<1e-9);assert.ok(Math.abs(h.x2-h.x1-40*mm)<1e-9);
  const rotated=sourceFixture({rotation:30,padAngle:45,offsetX:0,offsetY:0});
  assert.ok(Math.abs(manufacturingModel(rotated.raw,rotated.board).holes[0].angleDeg-165)<1e-9);
});

test('slot model rejects incomplete dimensions, angle, plating, stale pose and ambiguous source identity',()=>{
  const changes=[f=>delete f.pad.hole.height,f=>delete f.pad.relativeAngle,f=>delete f.pad.plated,
    f=>f.pad.hole.width=f.pad.hole.height,f=>f.pad.padAngle=45,f=>f.raw.pads[0].id='wrong',
    f=>f.raw.pads.push({...f.raw.pads[0]}),f=>f.board.components[0].rotationDeg=0,
    f=>f.board.components[0].layerId=2,f=>f.raw.docs.push(structuredClone(f.raw.docs[2]))];
  for(const change of changes){const fixture=sourceFixture();change(fixture);assert.throws(()=>manufacturingModel(fixture.raw,fixture.board));}
});

test('source holes with duplicated electrical numbers retain distinct physical identities',()=>{
  const f=sourceFixture(),second=structuredClone(f.pad);second.centerY+=100;
  f.raw.docs[2].recs.push({type:'PAD',id:'p1',body:second});
  f.raw.pads.push({...f.raw.pads[0],id:'compp1',x:80,rx:80,hole:second.hole});
  f.board.components[0].pads.push({...f.board.components[0].pads[0],x:80});
  const model=manufacturingModel(f.raw,f.board);assert.equal(model.holes.length,2);assert.deepEqual(model.holes.map(h=>h.padNumber),['0','0']);
  assert.equal(new Set(model.holes.map(h=>h.sourceId)).size,2);
});

test('unsupported source hole primitives and curved or missing board paths cannot use a rectangle fallback',()=>{
  for(const change of [f=>f.raw.docs[0].recs.push({type:'HOLE',id:'unsupported',body:{}}),f=>f.pad.defaultPad.padType='POLYGON',
    f=>f.board.outline.path[2]='ARC',f=>{delete f.board.outline.path;f.board.outline.bbox={x0:0,y0:0,x1:400,y1:400};}]){
    const f=sourceFixture();change(f);assert.throws(()=>manufacturingModel(f.raw,f.board));
  }
});

test('PnP converts explicit uniform mil units while retaining the native coordinate origin',()=>{
  const c={ref:'PART-A',footprint:'TEST',value:'10k',inPnp:true,centerSupported:true,x:2.54,y:5.08,midX:2.54,midY:5.08,rotation:90,layer:1};
  const text='Designator,Footprint,Value,Ref X,Ref Y,Mid X,Mid Y,Layer,Rotation\nPART-A,TEST,10k,100mil,200mil,100mil,200mil,T,90\n';
  const result=verifyPnp(text,{components:[c]});pass(result);assert.equal(result.sourceUnit,'mil');assert.equal(result.unit,'mm');
  unverified(verifyPnp(text.replace('100mil','2.54mm'),{components:[c]}));
  unverified(verifyPnp(text.replaceAll('100mil','110mil').replaceAll('200mil','210mil'),{components:[c]}));
  unverified(verifyPnp(text,{components:[{...c,centerSupported:false}]}));
  unverified(verifyPnp(text.replaceAll('100mil','-100mil').replace(',T,',',B,'),{components:[{...c,layer:2}]}));
});

test('Excellon parser reports geometric slots without claiming manufacturing readiness',()=>{
  const parsed=drillFromExcellon(drill());assert.equal(parsed.length,1);assert.equal(parsed[0].shape,'slot');
  assert.equal(parsed[0].length,1.4);assert.equal(parsed[0].plated,true);assert.equal(parsed[0].productionReady,undefined);
});
