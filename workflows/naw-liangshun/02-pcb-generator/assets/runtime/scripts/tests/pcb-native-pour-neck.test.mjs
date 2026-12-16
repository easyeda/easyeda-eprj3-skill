import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {rec} from '../p2-lib.mjs';import {nativeRecords} from '../pcb-native-geometry.mjs';
import {preparePourNeckPatch,patchClosedPourNecks} from '../pcb-native-pour-neck.mjs';
const pour=(net='RETURN',fineness=8)=>({netName:net,layerId:1,path:[[0,0,'L',100,0,100,100,0,0]],pourType:{pourType:'SOLID',fineness},keepIsland:false});
const fixture=()=>[rec('DOCHEAD',1,'pcb',{docType:'PCB',uuid:'board'}),rec('POUR',2,'old',pour()),'{"type":"POUR","ticket":3,"id":"old"}|||',rec('POUR',4,'active',pour()),rec('POUR',5,'foreign',pour('OTHER')),rec('LINE',6,'line',{width:20})].join('\r\n');
const options={nets:['RETURN'],minimumMil:5,expectedLayers:[1]};
test('最小铜颈适配只改活跃的指定铺铜，保留删除历史、其他铜和间距字段',()=>{
 const original=fixture(),result=preparePourNeckPatch(original,options),a=original.split('\r\n'),b=result.text.split('\r\n');
 assert.deepEqual(a.filter((_,i)=>i!==3),b.filter((_,i)=>i!==3));
 const parsed=nativeRecords(result.text);assert.equal(parsed.docs[0].recs.find(r=>r.id==='active').body.pourType.fineness,5);assert.equal(parsed.docs[0].recs.find(r=>r.id==='foreign').body.pourType.fineness,8);
 assert.equal(result.proof.edits.length,1);assert.match(result.proof.status,/REQUIRES_NATIVE/);
});
test('禁止低于物理下限、猜测层、重复铺铜或不支持的铺铜类型',()=>{
 assert.throws(()=>preparePourNeckPatch(fixture(),{...options,minimumMil:0}),/physical/);
 assert.throws(()=>preparePourNeckPatch(fixture(),{...options,expectedLayers:[1,2]}),/exactly one/);
 assert.throws(()=>preparePourNeckPatch(fixture().replaceAll('SOLID','GRID'),options),/Unsupported/);
 assert.throws(()=>preparePourNeckPatch(fixture()+'\r\n'+rec('POUR',7,'extra',pour()),options),/exactly one/);
});
test('写文件须有成功关闭回执及匹配哈希，错误时不能修改目标',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pour-neck-')),file=path.join(dir,'board.epcb2'),original=fixture();fs.writeFileSync(file,original);
 const expectedSha256=createHash('sha256').update(original).digest('hex'),args={file,expectedSha256,...options};
 try{
   assert.throws(()=>patchClosedPourNecks(args),/writer-close/);assert.equal(fs.readFileSync(file,'utf8'),original);
   const closeProof={ok:true,value:{status:'closed',sessionId:'test-writer'}};
   assert.throws(()=>patchClosedPourNecks({...args,closeProof,expectedSha256:'0'.repeat(64)}),/hash changed/);
   const proof=patchClosedPourNecks({...args,closeProof});assert.equal(proof.closedSessionId,'test-writer');assert.equal(proof.afterSha256,createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
