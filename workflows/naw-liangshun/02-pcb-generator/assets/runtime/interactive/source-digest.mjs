import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Preserve the original interactive source binding byte for byte. */
export function sourceDigest(dir) {
  const hash = crypto.createHash('sha256');
  const walk = current => {
    for (const entry of fs.readdirSync(current, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw Error('Source links are unsupported: ' + full);
      if (entry.isDirectory()) { walk(full); continue; }
      hash.update(path.relative(dir, full).replaceAll('\\', '/') + ':');
      hash.update(fs.readFileSync(full));
      hash.update('\n');
    }
  };
  walk(dir);
  return hash.digest('hex');
}
