/* verify-source-integrity.mjs —— 独立核对源夹具在交互任务执行前后未被修改。
 *
 * 判据：与 prepare 时记录的 sourceHash 比较。哈希算法与 pcb-agent.mjs 的 sourceDigest 保持一致：
 * 按名排序遍历、相对路径（正斜杠）+ ':' + 文件字节 + '\n'。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = process.argv[2];
const stateFile = process.argv[3];
const BS = String.fromCharCode(92); /* 单个反斜杠，避免任何引号转义歧义 */

function sourceDigest(root) {
  const hash = crypto.createHash('sha256');
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      hash.update(path.relative(root, full).split(BS).join('/') + ':');
      hash.update(fs.readFileSync(full));
      hash.update('\n');
    }
  };
  walk(root);
  return hash.digest('hex');
}

const now = sourceDigest(path.resolve(dir));
const state = JSON.parse(fs.readFileSync(path.resolve(stateFile), 'utf8'));
const recorded = state.bindings?.sourceHash ?? null;
console.log(JSON.stringify({
  dir: path.resolve(dir),
  recordedInPrepare: recorded,
  currentHash: now,
  unchanged: recorded === now,
  verdict: recorded === now ? 'SOURCE_UNCHANGED' : 'SOURCE_CHANGED_OR_HASH_DIFFERS',
}, null, 2));
process.exitCode = recorded === now ? 0 : 1;
