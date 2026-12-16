import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

const terminal = entry => ['closed', 'destroyed', 'dead', 'exited', 'stopped'].includes(
  String(entry?.status ?? entry?.state ?? entry?.sessionState ?? '').toLowerCase());
const sessionIdOf = entry => entry?.sessionId ?? entry?.session_id ?? entry?.id;
const canonicalProjectPath = value => {
  if (typeof value !== 'string' || !value) return null;
  const windows = process.platform === 'win32' || /^(?:[a-z]:[\\/]|\\\\)/i.test(value);
  const normalized = (windows ? path.win32 : path).resolve(value).replace(/[\\/]+$/, '');
  return windows ? normalized.toLowerCase() : normalized;
};

/** Relocation requires a successful close for this writer and no nonterminal session on its exact project. */
export function closedProjectSessionProof(listed, { projectPath, sessionId, closeEvidence } = {}) {
  const closed = closeEvidence?.value, closedId = sessionIdOf(closed);
  if (listed?.ok !== true || !Array.isArray(listed.value)) throw Error('Cannot reconcile generated project sessions');
  if (closeEvidence?.ok !== true || typeof closedId !== 'string' || !closedId || !terminal(closed) || sessionId && sessionId !== closedId)
    throw Error('Generated writer lacks matching successful close evidence');
  const target = canonicalProjectPath(projectPath);
  if (!target) throw Error('Generated project path is missing');
  const directory = canonicalProjectPath((/^(?:[a-z]:[\\/]|\\\\)/i.test(projectPath) ? path.win32 : path).dirname(projectPath));
  const matches = listed.value.filter(entry => sessionIdOf(entry) === closedId ||
    [target, directory].includes(canonicalProjectPath(entry.path ?? entry.projectPath)));
  if (matches.some(entry => !terminal(entry))) throw Error('Generated project has a nonterminal or unknown session');
  return { sessionId: closedId, closeConfirmed: true, listedMatchingSessions: matches.length,
    writerListed: matches.some(entry => sessionIdOf(entry) === closedId), projectPath };
}

/** Keep the native working copy separate even when delivery uses the EDA project root. */
export function independentWorkDir(preferred, delivered) {
  const source = path.resolve(preferred), target = path.resolve(delivered);
  const work = canonicalProjectPath(source) === canonicalProjectPath(target)
    ? path.join(path.dirname(source), '.pcb-work', path.basename(source)) : source;
  if (inside(work, target) || inside(target, work)) throw Error('Working project and delivery must be independent directories');
  return work;
}

/** Relocate only this run's closed, newly generated project; verify every byte after the move. */
export function relocateGeneratedProject(state, delivered, name) {
  const source = path.resolve(state.projectDir), work = independentWorkDir(source, delivered);
  if (work === source) return { state, relocation: null };
  const root = path.dirname(source), physicalRoot = fs.realpathSync(root);
  if (fs.lstatSync(source).isSymbolicLink()) throw Error('Generated project relocation refuses symbolic links');
  if (path.resolve(state.projectPath) !== path.join(source, name + '.eprj3') || path.basename(source) !== name)
    throw Error('Generated project identity does not match the relocation source');
  if (fs.existsSync(work)) throw Error('Working project already exists: ' + work);
  const inventory = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink()) throw Error('Project relocation refuses symbolic links: ' + path.join(dir, entry.name));
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? inventory(file) : [file];
  });
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const proof = inventory(source).map(file => ({ path: path.relative(source, file), sha256: hash(file) }));
  const workParent = path.dirname(work);
  if (fs.existsSync(workParent) && !inside(physicalRoot, fs.realpathSync(workParent)))
    throw Error('Working directory resolves outside the EDA project root');
  if (!inside(root, work) || !inside(physicalRoot, fs.realpathSync(source)))
    throw Error('Generated project relocation escapes the EDA project root');
  fs.mkdirSync(workParent, { recursive: true });
  if (!inside(physicalRoot, fs.realpathSync(workParent))) throw Error('Working directory resolves outside the EDA project root');
  fs.renameSync(source, work);
  for (const file of proof) if (hash(path.join(work, file.path)) !== file.sha256)
    throw Error('Generated project changed during relocation: ' + file.path);
  return { state: { ...state, projectDir: work, projectPath: path.join(work, name + '.eprj3'), exportDir: path.join(work, 'exports') },
    relocation: { from: source, to: work, files: proof, sourceAbsent: !fs.existsSync(source), bytesUnchanged: true } };
}
