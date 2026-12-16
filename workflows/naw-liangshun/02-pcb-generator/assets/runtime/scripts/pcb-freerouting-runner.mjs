/** Pinned local solver; disables GUI, network services, telemetry and neckdown.
 * Every invocation retains DSN/SES/manifest/log/exit status for independent gates. */
import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
import {exportSpecctra,importSpecctraSession} from './pcb-specctra.mjs';
const jarSha256='f6f51bb02245e8e717f9359bd260cc9c5c0b1bc0acc8b7cb2cd5b8ffeb5de3c7';
export function createFreeroutingSolver({directory,javaFile,jarFile,passLimit=70}={}){
  const root=fileURLToPath(new URL('../../../../',import.meta.url));javaFile??=path.join(root,'runtime/tools/temurin-jre25/jdk-25.0.4.1+1-jre/bin/java.exe');jarFile??=path.join(root,'runtime/tools/freerouting-2.5.0/freerouting-2.5.0.jar');
  if(!path.isAbsolute(directory||'')||!path.isAbsolute(javaFile)||!path.isAbsolute(jarFile)||!fs.existsSync(javaFile)||!fs.existsSync(jarFile))throw Error('需要绝对证据目录及已安装的本机路由器');
  if(createHash('sha256').update(fs.readFileSync(jarFile)).digest('hex')!==jarSha256)throw Error('Freerouting JAR与已验证版本不符');
  if(!Number.isInteger(passLimit)||passLimit<1||passLimit>70)throw Error('Invalid offline solver pass limit');
  fs.mkdirSync(directory,{recursive:true});
  return async request=>{
    const {args,initialCopper,attempt,deadlineMs,...options}=request,dir=path.join(directory,'attempt-'+attempt);if(fs.existsSync(dir))throw Error('路由尝试证据已存在');fs.mkdirSync(dir);
    const write=(n,v)=>fs.writeFileSync(path.join(dir,n),JSON.stringify(v,null,2)),ex=exportSpecctra(args,{...options,initialCopper}),dsn=path.join(dir,'board.dsn'),ses=path.join(dir,'board.ses');
    // Do not rewrite protected copper to Specctra fix: the pinned backend can
    // treat that combined object as an unfixable same-net trace/via collision.
    // protect keeps it unmodified while preserving independent readback gates.
    fs.writeFileSync(dsn,ex.dsn);write('manifest.json',ex.manifest);write('initial-copper.json',initialCopper);
    const budget=deadlineMs-Date.now()-15000;if(budget<1000)throw Error('路由剩余预算不足，保留已有候选');
    const seconds=Math.floor(budget/1000),timeout=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':'),cmd=['-Xmx4g','-Djava.awt.headless=true','-jar',jarFile,'-de',dsn,'-do',ses,'--gui.enabled=false','--api_server.enabled=false','--mcp_server.enabled=false','--profile.allow_telemetry=false','--profile.allow_contact=false','-da','-mp',String(passLimit),'--router.fanout.enabled=false','--router.optimizer.enabled=true','--router.optimizer.max_threads=1','--router.automatic_neckdown=false','--router.job_timeout='+timeout,'--user_data_path='+path.join(dir,'freerouting-data')];
    const fd=fs.openSync(path.join(dir,'router.log'),'wx'),start=Date.now(),child=spawn(javaFile,cmd,{stdio:['ignore',fd,fd],windowsHide:true});let killed=false,terminal;
    write('process.json',{pid:child.pid,cmd,jarSha256,startedAt:new Date().toISOString()});
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{killed=true;child.kill();},budget+1000);child.once('error',error=>{clearTimeout(timer);fs.closeSync(fd);reject(error);});child.once('exit',(code,signal)=>{clearTimeout(timer);fs.closeSync(fd);terminal={code,signal,killed,ms:Date.now()-start,ses:fs.existsSync(ses)};write('terminal.json',terminal);resolve();});});
    if(terminal.killed||terminal.code!==0||!fs.existsSync(ses))throw Error('Freerouting未正常完成；日志和失败候选已保留');
    // The pinned solver exports placement on a 0.01 mil grid. No pose is imported.
    return importSpecctraSession(fs.readFileSync(ses,'utf8'),ex.manifest,{initialCopper,placementGridMil:.01});
  };
}





