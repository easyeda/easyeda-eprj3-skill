import test from 'node:test';
import assert from 'node:assert/strict';
import {invokeSchemaSurface} from '../../../../scripts/cli-contract.mjs';
test('invoke schema detection does not depend on minified receiver identity',()=>{
  for(const receiver of ['n','s','client42']){
    const surface=invokeSchemaSurface(receiver+'.command("invoke",{input:{properties:{session:S,code:C,fn:F,args:A,extUuid:E,timeout:T,codeFile:P}}})');
    assert.equal(Object.values(surface).every(Boolean),true);
  }
});
test('unrelated commands cannot supply a missing invoke option',()=>{
  const surface=invokeSchemaSurface('s.command("invoke",{input:{properties:{session:S}}});s.command("other",{input:{properties:{code:C}}})');
  assert.equal(surface.session,true);
  assert.equal(surface.code,false);
  assert.equal(invokeSchemaSurface('s.command("other",{input:{properties:{session:S,code:C}}})').code,false);
});
