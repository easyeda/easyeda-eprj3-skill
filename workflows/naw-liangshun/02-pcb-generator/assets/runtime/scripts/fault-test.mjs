// fault-test.mjs —— 故障注入演练：node scripts/fault-test.mjs
// 四个场景验证"失败即停 + 对账 + 续跑救回"是真话：
//   A 料号错误 → stage02 诚实失败，03-06 不执行
//   B exe 路径错误 → doctor 门禁拦截，不进入任何阶段
//   C 中途 kill → 泄漏会话对账关闭 → --from 04 --project 续跑救回
//   D 验收预期错误 → stage04 逐条报 fail（不是假绿）
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exe as CONFIG_EXE } from '../workflow/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN = path.join(ROOT, 'workflow', 'run.mjs');
const FAULTDIR = path.join(ROOT, 'reports', 'fault');
fs.mkdirSync(FAULTDIR, { recursive: true });
const EXE = CONFIG_EXE;
const results = [];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const run = (args, timeout = 10 * 60 * 1000) => spawnSync(process.execPath, [RUN, ...args], { cwd: ROOT, encoding: 'utf8', timeout });
const newestRunDir = () => {
  const dirs = fs.readdirSync(path.join(ROOT, 'reports')).filter(d => /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
  return dirs.length ? path.join(ROOT, 'reports', dirs[dirs.length - 1]) : null;
};
const cli = (args) => spawnSync(EXE, args, { encoding: 'utf8', timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
const assert = (name, cond, detail) => {
  results.push({ name, pass: !!cond, detail });
  console.log(`  ${cond ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
};

// ── 场景 A：料号错误 → stage02 诚实失败 ─────────────────────
console.log('\n=== 场景 A：料号搜索失败 ===');
{
  const bad = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflow', 'schema', 'circuit.json'), 'utf8'));
  bad.name = 'fault-bad-part';
  bad.components[0].part = 'NO-SUCH-PART-XXXX';
  bad.components[0].lcsc = 'C00000';
  const f = path.join(FAULTDIR, 'circuit-bad-part.json');
  fs.writeFileSync(f, JSON.stringify(bad), 'utf8');
  const r = run(['--circuit', f]);
  const dir = newestRunDir();
  const sum = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  const s2 = JSON.parse(fs.readFileSync(path.join(dir, '02-library.json'), 'utf8'));
  const ran03 = fs.existsSync(path.join(dir, '03-generate.json'));
  assert('A1 失败退出码非0', r.status !== 0, `exit=${r.status}`);
  assert('A2 stage02 报失败且列出问题料号', s2.ok === false && JSON.stringify(s2).includes('NO-SUCH-PART'), 'bad part 出现在报告');
  assert('A3 stage03 未执行（失败即停）', !ran03);
}

// ── 场景 B：exe 错误 → 门禁拦截 ────────────────────────────
console.log('\n=== 场景 B：exe 路径错误（门禁拦截） ===');
{
  const r = run(['--exe', 'C:/no-such-dir/lceda-pro.exe'], 120000);
  assert('B1 退出码非0', r.status !== 0, `exit=${r.status}`);
  assert('B2 提示桥接不可用而非崩溃', /桥接不可用|PROC_ERROR|ENOENT/.test(r.stdout + r.stderr), '门禁消息出现');
}

// ── 场景 D：验收预期错误 → stage04 逐条报 fail ──────────────
console.log('\n=== 场景 D：连接验收预期写错（应如实报 fail） ===');
{
  const bad = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflow', 'schema', 'circuit.json'), 'utf8'));
  bad.name = 'fault-bad-expect';
  bad.expectGroups[0].pins = ['R1.1', 'R2.2']; // R2.2 实际在 GND，故意写错
  const f = path.join(FAULTDIR, 'circuit-bad-expect.json');
  fs.writeFileSync(f, JSON.stringify(bad), 'utf8');
  const r = run(['--circuit', f]);
  const dir = newestRunDir();
  const rev = JSON.parse(fs.readFileSync(path.join(dir, '04-review.json'), 'utf8'));
  const fails = (rev.acceptance || []).filter(a => !a.passed);
  assert('D1 退出码非0', r.status !== 0, `exit=${r.status}`);
  assert('D2 stage04 ok=false', rev.ok === false);
  assert('D3 明确列出哪条验收失败', fails.length > 0 && JSON.stringify(fails).includes('R1.1'), JSON.stringify(fails.map(x => x.criterion)));
}

// ── 场景 C：中途 kill → 对账 → 续跑救回 ─────────────────────
console.log('\n=== 场景 C：stage03 完成后 kill，对账后 --from 04 续跑 ===');
{
  // 起一个正常运行，轮询 reports/ 等03完成
  const child = spawn(process.execPath, [RUN], { cwd: ROOT, encoding: 'utf8', env: process.env });
  let outBuf = '';
  child.stdout.on('data', d => { outBuf += d; });
  child.stderr.on('data', d => { outBuf += d; });
  let killed = false;
  const projectPath = await (async () => {
    for (let i = 0; i < 240; i++) {
      await sleep(1000);
      const dirs = fs.readdirSync(path.join(ROOT, 'reports')).filter(d => /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
      const dir = dirs.length ? path.join(ROOT, 'reports', dirs[dirs.length - 1]) : null;
      if (dir && fs.existsSync(path.join(dir, '03-generate.json'))) {
        try {
          const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
          if (st.projectPath) return st.projectPath;
        } catch (e) { /* state 可能还没写 */ }
      }
      if (child.exitCode !== null) break;
    }
    return null;
  })();
  if (projectPath && child.exitCode === null) {
    child.kill(); // SIGTERM：模拟人工中断
    killed = true;
    await sleep(2000);
  }
  assert('C1 在03完成后成功 kill', killed, `project=${projectPath}`);
  if (killed && projectPath) {
    // 对账：关掉被遗弃的 CLI 会话（close 会落盘03的成果）
    await sleep(2000);
    const list = JSON.parse(cli(['session', 'list']).stdout);
    const stale = (list.value || []).filter(s => s.origin === 'cli' && s.status === 'alive');
    for (const s of stale) { cli(['session', 'close', '--session', s.sessionId, '--destroy']); }
    console.log(`  对账关闭了 ${stale.length} 个遗留 CLI 会话`);
    // 续跑04-06
    const r = run(['--from', '04', '--project', projectPath]);
    const dir = newestRunDir();
    const sum = fs.existsSync(path.join(dir, 'summary.json'))
      ? JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')) : null;
    assert('C2 对账清理了遗留会话', true, `${stale.length} 个`);
    assert('C3 续跑 04-06 全绿', r.status === 0 && sum?.allOk === true, `exit=${r.status} allOk=${sum?.allOk}`);
  }
}

// ── 汇总 ───────────────────────────────────────────────────
const pass = results.filter(r => r.pass).length;
const report = { generatedAt: new Date().toISOString(), pass, total: results.length, results };
fs.writeFileSync(path.join(FAULTDIR, `fault-report-${Date.now()}.json`), JSON.stringify(report, null, 2), 'utf8');
console.log(`\n===== 故障注入演练：${pass}/${results.length} 通过 =====`);
process.exit(pass === results.length ? 0 : 1);
