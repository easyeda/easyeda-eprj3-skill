/* 一次性静态扫描：未用导入、未用导出、TODO/FIXME 残留。
 * 输出供人工判断，不自动改代码。 */
import fs from 'node:fs';
import path from 'node:path';

const DIR = '02-pcb-generator/assets/runtime/interactive';
const files = [
  ...fs.readdirSync(DIR).filter((f) => f.endsWith('.mjs')).map((f) => path.join(DIR, f)),
  path.join(DIR, 'code'),
  'pcb-agent.mjs',
].flatMap((p) => (fs.statSync(p).isDirectory()
  ? fs.readdirSync(p).filter((f) => f.endsWith('.js')).map((f) => path.join(p, f))
  : [p]));

const allText = files.map((f) => ({ f, t: fs.readFileSync(f, 'utf8') }));

let issues = 0;

/* 1) 未用导入：`import { a, b } from ...` 里在文件其余部分没再出现的名字 */
for (const { f, t } of allText) {
  const body = t.replace(/^import[^;]+;$/gm, '');
  for (const m of t.matchAll(/^import\s*\{([^}]+)\}\s*from/gm)) {
    const names = m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean);
    for (const n of names) {
      const re = new RegExp('\\b' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
      if (!re.test(body)) {
        console.log('未用导入  ' + f + ': ' + n);
        issues++;
      }
    }
  }
}

/* 2) 未用导出：export 的名字在「其它实现文件 + 全部测试」里都没被引用 */
const exportNames = [];
for (const { f, t } of allText) {
  for (const m of t.matchAll(/^export\s+(?:async\s+)?(?:function|const|class)\s+(\w+)/gm)) {
    exportNames.push({ f, n: m[1] });
  }
}
/* 测试也是消费者，必须计入，否则会把「只被测试用到」的导出误报成死代码 */
const testDir = '05-tests/interactive';
const testText = fs.existsSync(testDir)
  ? fs.readdirSync(testDir).filter((f) => f.endsWith('.mjs')).map((f) => fs.readFileSync(path.join(testDir, f), 'utf8')).join('\n')
  : '';
const consumerText = allText.map((x) => x.t).join('\n') + '\n' + testText;
for (const { f, n } of exportNames) {
  const re = new RegExp('\\b' + n + '\\b', 'g');
  const total = (consumerText.match(re) || []).length;
  if (total <= 1) {
    console.log('未用导出  ' + path.basename(f) + ': ' + n + '（实现+测试中仅出现 ' + total + ' 次，即只有定义处）');
    issues++;
  }
}

/* 3) TODO / FIXME / XXX */
for (const { f, t } of allText) {
  const lines = t.split(/\r?\n/);
  lines.forEach((l, i) => {
    if (/\b(TODO|FIXME|XXX|HACK)\b/.test(l)) {
      console.log('待办标记  ' + f + ':' + (i + 1) + ': ' + l.trim().slice(0, 100));
      issues++;
    }
  });
}

console.log('');
console.log(issues ? '静态扫描: ' + issues + ' 处需人工判断' : '静态扫描: 无未用导入/导出，无待办标记');
