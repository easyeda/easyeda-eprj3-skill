import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {saveLayoutReview} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {initialWorkflow} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {ProtocolError} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const closedSession=sessionId=>({ok:true,closed:true,sessionId,raw:{sessionId,status:'closed'}});
const board=()=>({components:[{componentId:'component',ref:'R1',x:50,y:50,rotationDeg:0,layerId:1,locked:false,
  pads:[{padNumber:'1',net:'SIGNAL',x:45,y:50,w:8,h:10}]}],outline:{bbox:{x0:0,y0:0,x1:100,y1:100}},
  copperLayers:2,lines:[],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true},drc:[]});

function fixture(){
  const calls=[],evidence=[],operations=[],reviews=[],versions=[];
  let currentBoard=board(),currentSession={sessionId:'writer',closedAt:null};
  let state={status:'ACTIVE',revision:3,geometryHash:geometryHash(currentBoard),
    bindings:{projectPath:path.resolve('runtime/interactive/unit-review/project.eprj3'),sourceHash:'source',constraintsSha256:'constraints'},
    workflow:initialWorkflow(),coordSources:{R1:'agent_choice'}};
  const io={
    withWriterLease:async(_task,fn)=>fn(),requireState:()=>structuredClone(state),assertNoPendingWrites:()=>{},
    readSession:()=>structuredClone(currentSession),
    readBoard:async(_task,options)=>{calls.push(options?.includeDrc?'read:cold':'read:writer');return {ok:true,board:structuredClone(currentBoard)};},
    saveProject:async()=>{calls.push('save');return {ok:true};},
    readBoundNative:()=>{calls.push('native');return {raw:{},file:'synthetic.epcb2'};},hashNative:()=> 'native-hash',
    closeWriterSession:async()=>{const id=currentSession.sessionId;calls.push('close:'+id);currentSession={...currentSession,closedAt:'closed'};return closedSession(id);},
    openWriterSession:async()=>{calls.push('open:cold');currentSession={sessionId:'cold',closedAt:null};return {ok:true,sessionId:'cold',reused:false};},
    verifyLayoutNative:()=>({status:'PASS'}),verifyProjectNative:(_task,_board,_constraints,options)=>{assert.equal(options.layoutOnly,true);return {status:'PASS'};},
    layoutDrcEvidence:()=>({ok:true,status:'PASS'}),diagnosticReviewAcceptance:()=>({}),layoutEnvelopes:()=>[],
    projectFiles:dir=>{assert.ok(currentSession.closedAt,'files may be hashed only after close');calls.push('hash');return [{path:path.join(dir,'synthetic.eprj3'),sha256:'file-hash'}];},
    preserveProjectVersion:(_task,_state,{kind})=>{assert.ok(currentSession.closedAt,'archive requires a closed session');calls.push('preserve:'+kind);versions.push(kind);
      return {versionId:kind+'-version',dir:path.resolve('runtime/interactive/unit-review/archive'),projectPath:path.resolve('runtime/interactive/unit-review/archive/project.eprj3')};},
    refreshProjectVersionManifest:version=>{assert.equal(version.versionId,'layout-version');assert.ok(calls.includes('review'),'manifest refresh follows review write');calls.push('refresh-manifest');},
    writeJson:(file,value)=>{calls.push('review');reviews.push({file,value:structuredClone(value)});},
    writeState:(_task,next)=>{calls.push('state:'+(next.workflow?.stage||next.status));state=structuredClone(next);},
    writeEvidence:(_task,file,value)=>{calls.push('evidence');evidence.push({file,value:structuredClone(value)});},
    appendOperation:(_task,value)=>operations.push(structuredClone(value)),
  };
  return {io,calls,evidence,operations,reviews,versions,run:()=>saveLayoutReview('unit-review',{pcb:{}},io),
    get board(){return currentBoard;},set board(value){currentBoard=value;},
    get session(){return currentSession;},set session(value){currentSession=value;},
    get state(){return state;},set state(value){state=value;}};
}
function rejected(f,result,code){
  assert.equal(result.ok,false);if(code)assert.equal(result.code,code);
  assert.equal(f.reviews.length,0);assert.equal(f.state.workflow.currentReview,null);
  assert.equal(f.evidence.length,1);assert.equal(f.evidence[0].file,result.evidence);
  assert.equal(f.operations.at(-1).kind,'layout-review-rejected');
}

test('layout review hashes and archives only after both native session closes',async()=>{
  const f=fixture(),r=await f.run();assert.equal(r.ok,true);assert.equal(r.status,'AWAITING_LAYOUT_REVIEW');
  assert.ok(f.calls.indexOf('close:writer')<f.calls.indexOf('open:cold'));
  assert.ok(f.calls.indexOf('close:cold')<f.calls.indexOf('hash'));
  assert.ok(f.calls.indexOf('hash')<f.calls.indexOf('preserve:layout'));
  assert.ok(f.calls.indexOf('review')<f.calls.indexOf('refresh-manifest'));
  assert.ok(f.calls.indexOf('refresh-manifest')<f.calls.indexOf('state:AWAITING_LAYOUT_REVIEW'));
  assert.deepEqual(f.versions,['layout']);assert.equal(f.evidence.length,0);
  const review=f.reviews[0].value;
  assert.equal(review.writerSessionClose.raw.status,'closed');assert.equal(review.coldSessionClose.raw.status,'closed');
  assert.equal(review.coldProof.bothNativeReadbacksBound,true);assert.equal(review.deliveryFiles.length,1);
  assert.equal(review.coldProof.postCloseNativeBound,true);
  assert.equal(review.coldProof.postCloseNativeSha256,review.coldProof.coldNativeSha256);
  assert.equal(f.state.workflow.stage,'AWAITING_LAYOUT_REVIEW');assert.equal(f.state.workflow.routingApproval,null);
});

test('an unfinished writer close prevents cold opening',async()=>{
  const f=fixture(),original=f.io.closeWriterSession;let release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  f.io.closeWriterSession=async()=>{if(f.session.sessionId==='writer'){entered();await new Promise(resolve=>{release=resolve;});}return original();};
  const running=f.run();await started;
  assert.equal(f.calls.includes('open:cold'),false);assert.equal(f.versions.length,0);
  release();assert.equal((await running).ok,true);
});

test('an unfinished cold close cannot produce a layout archive or successful review',async()=>{
  const f=fixture(),original=f.io.closeWriterSession;let release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  f.io.closeWriterSession=async()=>{if(f.session.sessionId==='cold'){entered();await new Promise(resolve=>{release=resolve;});}return original();};
  const running=f.run();await started;
  assert.equal(f.calls.includes('hash'),false);assert.equal(f.versions.length,0);assert.equal(f.reviews.length,0);
  release();assert.equal((await running).ok,true);
});

for(const [name,invalid] of [
  ['failure',{ok:false,closed:false,sessionId:'writer'}],
  ['missing native close status',{...closedSession('writer'),raw:{sessionId:'writer'}}],
  ['native session still running',{...closedSession('writer'),raw:{sessionId:'writer',status:'running'}}],
  ['different native session',{...closedSession('writer'),raw:{sessionId:'other',status:'closed'}}],
  ['different closed session',closedSession('other')],
  ['missing close result',{ok:true,closed:false,reason:'NO_SESSION'}],
])test('writer '+name+' blocks cold review and records recovery',async()=>{
  const f=fixture();f.io.closeWriterSession=async()=>{f.calls.push('close:writer');return invalid;};
  const r=await f.run();rejected(f,r,'RECOVERY_REQUIRED');assert.equal(f.state.status,'RECOVERY_REQUIRED');
  assert.equal(f.calls.includes('open:cold'),false);assert.equal(f.versions.length,0);
  assert.equal(f.calls.filter(x=>x==='close:writer').length,1);
});

test('writer close exception records recovery without repeating close',async()=>{
  const f=fixture();f.io.closeWriterSession=async()=>{f.calls.push('close:writer');throw Error('close writer exception');};
  const r=await f.run();rejected(f,r,'RECOVERY_REQUIRED');assert.equal(f.state.status,'RECOVERY_REQUIRED');
  assert.equal(f.calls.filter(x=>x==='close:writer').length,1);assert.equal(f.calls.includes('open:cold'),false);
});

for(const [name,change] of [
  ['failed initial read',f=>{f.io.readBoard=async()=>({ok:false,code:'SESSION_LOST',message:'writer read failed'});}],
  ['initial read exception',f=>{f.io.readBoard=async()=>{throw Error('writer read exception');};}],
  ['stale geometry',f=>{f.state={...f.state,geometryHash:'stale'};}],
  ['incomplete initial read',f=>{f.board.readIntegrity.complete=false;}],
  ['save returns failure',f=>{f.io.saveProject=async()=>({ok:false,code:'RECOVERY_REQUIRED',message:'save failed'});}],
  ['save throws',f=>{f.io.saveProject=async()=>{throw Error('save exception');};}],
  ['saved source parse exception',f=>{f.io.readBoundNative=()=>{throw Error('saved source invalid');};}],
])test(name+' closes the owned writer and leaves failure evidence',async()=>{
  const f=fixture();change(f);const r=await f.run();rejected(f,r);
  assert.equal(f.calls.filter(x=>x==='close:writer').length,1);assert.ok(f.session.closedAt);
  assert.equal(f.calls.includes('open:cold'),false);assert.equal(f.versions.length,0);
});

test('pending writes are rejected before taking ownership or closing a running writer',async()=>{
  const f=fixture();f.io.assertNoPendingWrites=()=>{throw new ProtocolError('RECOVERY_REQUIRED','pending write');};
  await assert.rejects(f.run(),error=>error.code==='RECOVERY_REQUIRED');
  assert.deepEqual(f.calls,[]);assert.equal(f.evidence.length,0);assert.equal(f.session.closedAt,null);
});

for(const [name,change] of [
  ['failed readiness with known session',f=>{f.io.openWriterSession=async()=>{f.session={sessionId:'cold',closedAt:null};return {ok:false,sessionId:'cold'};};}],
  ['readiness exception after recording session',f=>{f.io.openWriterSession=async()=>{f.session={sessionId:'cold',closedAt:null};throw Error('readiness failed');};}],
  ['reused cold session',f=>{const original=f.io.openWriterSession;f.io.openWriterSession=async()=>({...await original(),reused:true});}],
  ['writer ID returned as cold session',f=>{f.io.openWriterSession=async()=>{f.session={sessionId:'writer',closedAt:null};return {ok:true,sessionId:'writer'};};}],
  ['failed cold read',f=>{const original=f.io.readBoard;f.io.readBoard=async(...args)=>args[1]?.includeDrc?{ok:false,code:'SESSION_LOST',message:'cold read failed'}:original(...args);}],
  ['cold read exception',f=>{const original=f.io.readBoard;f.io.readBoard=async(...args)=>{if(args[1]?.includeDrc)throw Error('cold read exception');return original(...args);};}],
  ['cold source parse exception',f=>{const original=f.io.readBoundNative;f.io.readBoundNative=(...args)=>{if(f.session.sessionId==='cold')throw Error('cold source invalid');return original(...args);};}],
  ['changed cold geometry',f=>{const original=f.io.openWriterSession;f.io.openWriterSession=async()=>{f.board.components[0].x++;return original();};}],
  ['incomplete cold geometry',f=>{const original=f.io.openWriterSession;f.io.openWriterSession=async()=>{f.board.readIntegrity.complete=false;return original();};}],
  ['native layout verifier exception',f=>{f.io.verifyLayoutNative=()=>{throw Error('layout verifier failed');};}],
])test(name+' closes the audit session and cannot archive success',async()=>{
  const f=fixture();change(f);const r=await f.run();rejected(f,r);
  assert.equal(r.coldSessionClose?.closed,true);assert.ok(f.session.closedAt);
  assert.equal(f.versions.length,0);assert.equal(f.calls.includes('hash'),false);
});

for(const [name,result] of [
  ['failure',{ok:false,closed:false,sessionId:'cold'}],
  ['missing native status',{...closedSession('cold'),raw:{sessionId:'cold'}}],
  ['mismatching native ID',{...closedSession('cold'),raw:{sessionId:'other',status:'closed'}}],
  ['mismatching closed ID',closedSession('other')],
])test('cold close '+name+' requires recovery and withholds archive',async()=>{
  const f=fixture(),original=f.io.closeWriterSession;
  f.io.closeWriterSession=async()=>f.session.sessionId==='cold'?result:original();
  const r=await f.run();rejected(f,r,'RECOVERY_REQUIRED');assert.equal(f.state.status,'RECOVERY_REQUIRED');
  assert.equal(f.versions.length,0);assert.equal(f.calls.includes('hash'),false);
});

test('cold close exception leaves failure evidence and recovery state',async()=>{
  const f=fixture(),original=f.io.closeWriterSession;
  f.io.closeWriterSession=async()=>{if(f.session.sessionId==='cold')throw Error('cold close failed');return original();};
  const r=await f.run();rejected(f,r,'RECOVERY_REQUIRED');assert.equal(f.state.status,'RECOVERY_REQUIRED');
  assert.equal(f.versions.length,0);assert.equal(f.calls.includes('hash'),false);
});

test('native project gate failure preserves a failure version after confirmed close',async()=>{
  const f=fixture();f.io.verifyProjectNative=()=>({status:'FAIL',project:{checks:[{rule:'BOARD_THICKNESS',status:'FAIL'}]}});
  const r=await f.run();rejected(f,r,'CONSTRAINT_VIOLATION');assert.deepEqual(f.versions,['failure']);
  assert.equal(r.coldSessionClose.raw.status,'closed');assert.ok(f.calls.indexOf('close:cold')<f.calls.indexOf('preserve:failure'));
  assert.equal(f.evidence[0].value.project.project.checks[0].rule,'BOARD_THICKNESS');
});

test('post-close file hash failure cannot archive a successful review',async()=>{
  const f=fixture();f.io.projectFiles=()=>{throw Error('unreadable file');};
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');assert.equal(r.coldSessionClose.closed,true);assert.equal(f.versions.length,0);
});

test('cold close PCB byte changes preserve a failure version despite unchanged observed poses',async()=>{
  const f=fixture(),original=f.io.closeWriterSession;let nativeHash='before-close';
  f.io.hashNative=()=>nativeHash;
  f.io.closeWriterSession=async()=>{
    const id=f.session.sessionId,result=await original();
    if(id==='cold')nativeHash='changed-during-cold-close';
    return result;
  };
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');
  assert.deepEqual(f.versions,['failure']);assert.equal(r.failureVersion.versionId,'failure-version');
  assert.equal(r.coldSessionClose.raw.status,'closed');assert.equal(f.calls.includes('hash'),false);
  assert.match(r.postCloseNativeFailure.message,/关闭后/);
  assert.equal(f.evidence[0].value.postCloseNative.closedNativeSha256,nativeHash);
  assert.equal(f.evidence[0].value.postCloseNative.coldNativeSha256,'before-close');
  assert.deepEqual(f.evidence[0].value.beforeBoard,f.evidence[0].value.coldBoard);
});

test('post-close native readback mismatch preserves failure and never creates a review',async()=>{
  const f=fixture(),original=f.io.readBoundNative;
  f.io.readBoundNative=(...args)=>{
    if(f.session.sessionId==='cold'&&f.session.closedAt)throw Error('Persisted native copper differs from frozen cold board');
    return original(...args);
  };
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');
  assert.deepEqual(f.versions,['failure']);assert.match(r.postCloseNativeFailure.message,/frozen cold board/);
  assert.equal(r.coldSessionClose.closed,true);assert.equal(f.calls.includes('hash'),false);
});

test('post-close native file selection cannot change even when a mock hash is equal',async()=>{
  const f=fixture(),original=f.io.readBoundNative;
  f.io.readBoundNative=(...args)=>{
    const native=original(...args);
    return f.session.sessionId==='cold'&&f.session.closedAt?{...native,file:'different.epcb2'}:native;
  };
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');
  assert.deepEqual(f.versions,['failure']);assert.equal(f.evidence[0].value.postCloseNative.sameFile,false);
});

test('post-close native mismatch retains rejection evidence if failure archiving also fails',async()=>{
  const f=fixture(),original=f.io.hashNative;
  f.io.hashNative=(...args)=>f.session.sessionId==='cold'&&f.session.closedAt?'changed-after-close':original(...args);
  f.io.preserveProjectVersion=()=>{throw Error('failure archive unavailable');};
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');
  assert.match(r.archiveFailure,/failure archive unavailable/);assert.equal(r.failureVersion,undefined);
  assert.equal(r.coldSessionClose.closed,true);assert.equal(f.versions.length,0);
});

test('archive failure remains a failed review with both sessions already closed',async()=>{
  const f=fixture();f.io.preserveProjectVersion=()=>{throw Error('archive failed');};
  const r=await f.run();rejected(f,r,'READBACK_MISMATCH');assert.equal(r.coldSessionClose.closed,true);assert.ok(f.session.closedAt);
});
function adoptedFixture(){
 const f=fixture();f.board.lines=[{id:'wire-81',net:'SIGNAL',layerId:1,x1:45,y1:50,x2:65,y2:50,widthMil:8}];
 f.state={...f.state,geometryHash:geometryHash(f.board),workflow:{...f.state.workflow,stage:'ADOPTED_REWORK'}};
 f.io.adoptedRoutingReview=true;f.io.verifyAdoptedReviewBoard=()=>({ok:true,layout:{status:'PASS'},project:{status:'PASS'}});
 f.io.exportNetlists=async()=>{f.calls.push('netlist-export');return {ok:true,value:{ok:true}};};
 f.io.verifyFinalNetlists=()=>Object.fromEntries(['COMPONENT_IDENTITY','NET_TOPOLOGY_READBACK','INDEPENDENT_NETLIST'].map(k=>[k,{status:'PASS'}]));
 return f;
}
test('explicit adopted review retains copper and performs fresh netlists inside cold session',async()=>{
 const f=adoptedFixture(),r=await f.run();assert.equal(r.ok,true);
 assert.ok(f.calls.indexOf('netlist-export')>f.calls.indexOf('open:cold'));
 assert.ok(f.calls.indexOf('netlist-export')<f.calls.indexOf('close:cold'));
 assert.equal(f.reviews[0].value.containsExistingCopper,true);assert.equal(f.reviews[0].value.pcbVerified,false);
});
test('ordinary layout review still rejects existing copper',async()=>{
 const f=adoptedFixture();delete f.io.adoptedRoutingReview;const r=await f.run();assert.equal(r.ok,false);assert.equal(f.calls.includes('open:cold'),false);
});
test('adopted cold copper changes fail even when component poses and native hash match',async()=>{
 const f=adoptedFixture(),open=f.io.openWriterSession;f.io.openWriterSession=async()=>{f.board.lines[0].x2++;return open();};
 const r=await f.run();assert.equal(r.ok,false);assert.equal(f.reviews.length,0);assert.ok(f.session.closedAt);
});
test('adopted fresh independent-netlist failure closes cold session and withholds review',async()=>{
 const f=adoptedFixture();f.io.verifyFinalNetlists=()=>({INDEPENDENT_NETLIST:{status:'FAIL'}});
 const r=await f.run();assert.equal(r.ok,false);assert.equal(f.reviews.length,0);assert.equal(f.session.closedAt,'closed');
});
test('adopted preflight cannot promote known illegal copper',async()=>{
 const f=adoptedFixture();f.io.verifyAdoptedReviewBoard=()=>({ok:false});const r=await f.run();
 assert.equal(r.ok,false);assert.equal(f.calls.includes('open:cold'),false);assert.equal(f.reviews.length,0);
});
