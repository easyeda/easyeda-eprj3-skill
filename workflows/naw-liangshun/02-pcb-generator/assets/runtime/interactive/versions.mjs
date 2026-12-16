/** Hash-bound, UUID-isolated versions; never overwrite an existing review or failure. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {copyAndIsolate} from '../../../scripts/from-project.mjs';
import {sha256,ProtocolError} from './protocol.mjs';
import {readSession} from './session.mjs';
import {localProjectDate,datedProjectName} from './project-date.mjs';
export function projectFiles(dir){
  const out=[];function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isSymbolicLink())throw new ProtocolError('CONSTRAINT_VIOLATION','版本目录含链接，禁止归档');if(e.isDirectory())walk(f);else out.push({path:f,sha256:sha256(fs.readFileSync(f))});}}walk(dir);return out.sort((a,b)=>a.path.localeCompare(b.path));
}
/**
 * Refresh the manifest after a generated review or evidence file is written.
 * The manifest deliberately excludes itself so its digest never becomes
 * self-referential. Callers that bind a review file should exclude both the
 * review and manifest from that review's file list, then refresh this manifest.
 */
export function refreshProjectVersionManifest(versionOrDir){
  const dir=typeof versionOrDir==='string'?versionOrDir:versionOrDir?.dir;
  if(!dir)throw new ProtocolError('PROTOCOL_INVALID','缺少版本目录');
  const manifestFile=path.join(dir,'version-manifest.json');
  if(!fs.existsSync(manifestFile))throw new ProtocolError('CONSTRAINT_VIOLATION','版本清单不存在');
  const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8').replace(/^\uFEFF/,''));
  const files=projectFiles(dir).filter(f=>path.resolve(f.path)!==path.resolve(manifestFile));
  const next={...manifest,files};
  const tmp=manifestFile+'.tmp-'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify(next,null,2),'utf8');
  fs.renameSync(tmp,manifestFile);
  return {...(typeof versionOrDir==='object'?versionOrDir:{}),files};
}
export function preserveProjectVersion(taskId,state,{kind='review',now=new Date()}={}){
  if(!readSession(taskId)?.closedAt)throw new ProtocolError('RECOVERY_REQUIRED','必须先确认关闭写会话，再建立独立工程版本');
  const activeDate=localProjectDate(now),createdAt=now.toISOString();
  const original=path.dirname(state.bindings.projectPath),before=projectFiles(original);
  const versionId=kind+'-'+activeDate+'-'+now.getTime()+'-'+crypto.randomBytes(4).toString('hex');
  const dir=path.join(path.dirname(original),'history',taskId,versionId),name=datedProjectName(taskId,now)+'-'+versionId;
  copyAndIsolate(original,dir,name);
  const after=projectFiles(original);if(JSON.stringify(before)!==JSON.stringify(after))throw new ProtocolError('RECOVERY_REQUIRED','归档期间原工程变化');
  // A working project may itself originate from an archived layout. Preserve its
  // copied provenance under a distinct name before writing this version's manifest.
  const manifestFile=path.join(dir,'version-manifest.json');
  if(fs.existsSync(manifestFile))fs.renameSync(manifestFile,path.join(dir,'inherited-version-'+crypto.randomBytes(8).toString('hex')+'.json'));
  const result={versionId,kind,taskId,activeDate,createdAt,projectName:name,sourceProjectPath:state.bindings.projectPath,projectPath:path.join(dir,name+'.eprj3'),dir,files:projectFiles(dir),originalFiles:before};
  fs.writeFileSync(path.join(dir,'version-manifest.json'),JSON.stringify(result,null,2),{flag:'wx'});
  result.files=projectFiles(dir);return result;
}
