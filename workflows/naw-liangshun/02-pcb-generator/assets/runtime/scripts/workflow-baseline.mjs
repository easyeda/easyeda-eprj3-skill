/** P0只读输入证据；首次落盘后不覆盖，便于独立复算前后文件哈希。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function hashTree(root) {
  const files = [];
  const visit = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile()) {
        const bytes = fs.readFileSync(file);
        files.push({ path: path.relative(root, file).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha256(bytes) });
      } else throw new Error(`输入中存在未支持的文件类型：${file}`);
    }
  };
  visit(root);
  return { root: path.resolve(root), files, manifestSha256: sha256(JSON.stringify(files)) };
}
