/** Exact native project inventories shared by cold status and manufacturing. */
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './protocol.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
// Keep the document types aligned with the source-isolation text formats.
const nativeFile = name => /\.(eprj3|epcb2|esch2|ecfg|epan2|evar)$/i.test(name);

export function projectFileManifest(projectPath) {
  need(typeof projectPath === 'string' && fs.existsSync(projectPath), 'Bound project is missing');
  need(fs.lstatSync(projectPath).isFile() && /\.eprj3$/i.test(projectPath), 'Bound project index is not a native project file');
  const root = path.dirname(path.resolve(projectPath)), actual = [];
  need(!fs.lstatSync(root).isSymbolicLink(), 'Project hash walk does not accept symlinks');
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      need(!entry.isSymbolicLink(), 'Project hash walk does not accept symlinks');
      if (entry.isDirectory()) walk(full);
      else if (nativeFile(entry.name)) {
        need(entry.isFile(), 'Native project entry is not a regular file');
        const bytes = fs.readFileSync(full);
        actual.push({ path: path.relative(root, full).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha256(bytes) });
      }
    }
  };
  walk(root);
  return actual.sort((a, b) => a.path.localeCompare(b.path));
}

export function currentProjectFiles(projectPath, expected) {
  need(Array.isArray(expected) && expected.length > 0, 'No closed-audit project hash manifest');
  const root = path.dirname(path.resolve(projectPath)), index = new Map();
  for (const item of expected) {
    need(item && typeof item.path === 'string' && item.path.length > 0 && !path.isAbsolute(item.path)
      && item.path === item.path.replaceAll('\\', '/') && nativeFile(item.path), 'Invalid native project manifest path');
    const full = path.resolve(root, item.path), relative = path.relative(root, full);
    need(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
      && relative.replaceAll('\\', '/') === item.path && !index.has(item.path), 'Native project manifest path escapes or repeats');
    need(Number.isSafeInteger(item.bytes) && item.bytes >= 0 && /^[a-f0-9]{64}$/.test(item.sha256 || ''), 'Invalid native project hash manifest entry');
    index.set(item.path, item);
  }
  need(index.has(path.basename(projectPath)), 'Native project manifest lacks the bound index');
  const actual = projectFileManifest(projectPath);
  need(actual.length === expected.length, 'Native project file set changed after cold audit');
  need(actual.every(file => index.get(file.path)?.sha256 === file.sha256 && index.get(file.path)?.bytes === file.bytes),
    'Native project bytes changed after cold audit');
  return actual;
}
