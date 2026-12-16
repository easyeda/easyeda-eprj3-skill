import fs from 'node:fs';
import {sha256,ProtocolError} from './protocol.mjs';

const library=new URL('./vendor/js-sha256/sha256.js',import.meta.url);
const librarySha256='2db6c8e554fbee14672368a0d7551a8ddd841ee96c91526eb7987a0179cfc717';
export function nativeDispatchHashSource(){
 const bytes=fs.readFileSync(library);
 if(sha256(bytes)!==librarySha256)throw new ProtocolError('RECOVERY_REQUIRED','Vendored native SHA-256 implementation changed');
 // Isolate the unmodified UMD library from both Node and editor globals.
 const prefix='const nativeDispatchSha256 = (() => { const window = {}; const process = undefined, module = undefined, define = undefined, self = undefined;\n'
  +bytes.toString('utf8')+'\nreturn window.sha256; })();\n';
 return prefix;
}
export function nativeDispatchSource(sourceFile){
 return nativeDispatchHashSource()+fs.readFileSync(sourceFile,'utf8');
}
export function writeNativeDispatchScript(sourceFile,destination){
 const source=nativeDispatchSource(sourceFile);
 fs.writeFileSync(destination,source,{encoding:'utf8',flag:'wx'});
 return {path:destination,sha256:sha256(source),librarySha256};
}
