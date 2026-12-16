#!/usr/bin/env node
/**
 * check-injected-tdz.mjs —— 注入脚本的「先用后声明」静态检查（不启动 EDA）。
 *
 * 背景（2026-10-20 真实跑）：pcb-gnd-fanout.js 里 expandRefs 引用了尚未声明的 fineRefs，
 * 抛 ReferenceError 让整段 GND 扇出中断。这类错误只有在 EDA 里真跑一次才会暴露，
 * 代价是一整轮（十几分钟）。所以提前静态查一遍。
 *
 * 口径：保守。只在【同一文件内，某 const/let 标识符在声明行之前出现了
 *      「名字后紧跟 ( 或 .」的形态】时报疑似，跳过注释行。
 *      宁可漏报也不误报——已实测宽松规则误报率过高，不进门禁。
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(import.meta.dirname, '..', 'assets', 'runtime', 'workflow', 'code');

export function findTdzSuspicions(dir = DIR) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/);
    /* 只看【顶层】声明（行首无缩进）：嵌套作用域里的同名 const 会造成大量误报，
       而真实踩过的 TDZ 恰恰发生在顶层初始化顺序上。 */
    const declLine = new Map();
    lines.forEach((ln, i) => {
      const m = /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/.exec(ln);
      if (m && !declLine.has(m[1])) declLine.set(m[1], i);
    });
    const isComment = (ln) => /^\s*(\/\/|\*|\/\*)/.test(ln);
    for (const [name, di] of declLine) {
      /* 名字后紧跟 ( 或 . —— 视为「当函数/对象用」，才是真使用 */
      const useRe = new RegExp('(?:[^\\w$.]|^)' + name.replace(/\$/g, '\\$') + '\\s*(?:\\(|\\.)');
      for (let i = 0; i < di; i++) {
        if (isComment(lines[i])) continue;
        /* 只认【顶层】使用（行首无缩进）：嵌套块里的同名变量是不同作用域，
           它们不构成 TDZ。 */
        if (/^\s/.test(lines[i])) continue;
        if (useRe.test(lines[i])) {
          out.push({ file: f, useLine: i + 1, declLine: di + 1, name });
          break;
        }
      }
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const hits = findTdzSuspicions();
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: hits.length === 0, hits }, null, 2));
  else if (!hits.length) console.log('OK  注入脚本无先用后声明（TDZ）');
  else {
    for (const h of hits) console.log(`FAIL  ${h.file}:${h.useLine} 用到 ${h.name}（声明在第 ${h.declLine} 行）`);
  }
  process.exitCode = hits.length ? 1 : 0;
}
