import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-import.js',import.meta.url),'utf8');
const block=source.slice(source.indexOf('const sourceIdentity ='),source.indexOf('const padBox ='));
const identity=vm.runInNewContext(block+';sourceIdentity');
const header={docType:'PCB',uuid:'pcb',client:'0123456789abcdef',updateTime:1794538918128,version:'1794538918128'};
const document=meta=>'{"type":"DOCHEAD"}||'+JSON.stringify(meta)+'|'+String.fromCharCode(10)+'{"type":"COMPONENT","id":"c"}||{"x":1,"y":2}|';
test('initialization identity accepts only known dynamic DOCHEAD metadata',()=>{
 const original=document(header),next=document({...header,client:'fedcba9876543210',updateTime:1794539003262,version:'1794539003262'});
 assert.equal(identity(original),identity(next));
 assert.notEqual(identity(original),identity(document({...header,uuid:'other'})));
 assert.notEqual(identity(original),identity(original.replace('"x":1','"x":2')));
 assert.notEqual(identity(original),identity(document({...header,extra:true})));
 for(const change of [{client:'unknown'},{version:'unknown'},{updateTime:null}])assert.throws(()=>identity(document({...header,...change})));
});
