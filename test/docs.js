'use strict';
// Exercise the published examples with the shipped fixture, never a live editor.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnCaptured } = require('./capture');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const skill = read('SKILL.md');
const cli = read('docs/cli.md');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eprj3-docs-'));

function run(argv, expected = 0) {
  const result = spawnCaptured(process.execPath, argv, { cwd: tmp });
  assert.equal(result.status, expected, `${argv.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

// Match the option names and arity produced by utils.printHelp. Do not execute
// arbitrary examples: some commands open the editor or overwrite a project.
const help = new Map();
function checkOptions(file, command, script) {
  if (!help.has(script)) {
    const source = read(script);
    if (!source.includes('printHelp(') || !source.includes("'--help'")) return;
    const { stdout } = run([path.join(root, script), '--help']);
    const options = new Map();
    for (const [, key, value] of stdout.matchAll(/^  (?:-\w, )?(--[\w-]+)( <value>)?/gm)) {
      options.set(key, !!value);
    }
    assert(options.size, `No options found for ${script}`);
    help.set(script, options);
  }
  const options = help.get(script);
  const tokens = command.split(/\s+#/)[0].replace(/[\[\]]/g, ' ').trim().split(/\s+/);
  for (const [i, token] of tokens.entries()) {
    if (!token.startsWith('--') || token === '--help') continue;
    const [key, inline] = token.split('=');
    assert(options.has(key), `${file}: unknown ${key} in ${command}`);
    if (options.get(key)) {
      const value = inline ?? tokens[i + 1];
      assert(value && !value.startsWith('--'), `${file}: missing value for ${key} in ${command}`);
    }
  }
}

function checkExamples() {
  const docs = fs.readdirSync(path.join(root, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`);
  for (const file of ['README.md', 'SKILL.md', ...docs]) {
    const text = read(file).replace(/\\\r?\n\s*/g, ' ');
    for (const [command, script] of text.matchAll(/\bnode (scripts\/[\w/-]+\.js)\b[^`\n]*(?:\r?\n[ \t]*--[^`\n]*)*/g)) {
      assert(fs.existsSync(path.join(root, script)), `${file}: missing ${script}`);
      if (command.includes('--')) checkOptions(file, command, script);
    }
  }
  for (const text of [skill, cli, read('scripts/eda.js')]) {
    assert.doesNotMatch(text, /\b__CLI__\.args\b/);
    assert.match(text, /`__args`/);
  }
  const boardHelp = read('docs/development.md').split('\n').find(line => line.startsWith('| `board`'));
  assert.match(boardHelp, /board\.width/);
  assert.match(boardHelp, /board\.height/);

  fs.copyFileSync(path.join(__dirname, 'fixtures/ai-resistor-link.json'), path.join(tmp, 'design.json'));
  const values = { '<project>': 'demo project', '<out.json>': 'review/netlist audit.json' };
  const commands = [...skill.matchAll(/^node (scripts\/(?:build|netlist|report)\.js) (.+)$/gm)];
  for (const [, script, flags] of commands) {
    run([path.join(root, script), ...flags.trim().split(/\s+/).map(token => values[token] ?? token)]);
  }
  const audit = JSON.parse(fs.readFileSync(path.join(tmp, values['<out.json>']), 'utf8'));
  assert.equal(audit.schema, 'eprj3-netlist-audit/1');
  assert.equal(audit.mechanical.specAvailable, true);
  assert.equal(audit.mechanical.ok, true);
  assert(fs.statSync(path.join(tmp, values['<project>'], 'project-report.md')).size > 0);
  run([path.join(root, 'scripts/report.js'), '--dir', values['<project>'], '--out', 'no-design.md']);
  assert.match(fs.readFileSync(path.join(tmp, 'no-design.md'), 'utf8'), /未提供板框尺寸/);
  const netlist = [path.join(root, 'scripts/netlist.js'), '--dir', values['<project>']];
  for (const flags of [['--audit'], ['--audit', '--json'], ['--audit=']]) {
    assert.match(run([...netlist, ...flags], 1).stderr, /Missing value for --audit/);
  }
  assert(!fs.existsSync(path.join(tmp, '--json')));
}

// Capture cmdRun's actual injected script at the CLI boundary in a child process.
function snippet(file, flags, expected = 0) {
  const command = path.join(root, 'scripts/eda.js');
  const stub = `
    const cli = require(${JSON.stringify(path.join(root, 'scripts/lib/cli.js'))});
    cli.requireCli = () => ({ bin: 'offline' });
    cli.openProject = () => 'mock';
    cli.closeSession = () => {};
    cli.invoke = (bin, session, code) => code;
    require(${JSON.stringify(command)});`;
  const result = run(['-e', stub, command, 'run', '--dir', '.', '--file', file, ...flags], expected);
  return JSON.parse(result.stdout);
}

async function checkRun() {
  const source = cli.match(/```js\s+(\/\/ route\.js[\s\S]*?)```/)[1];
  fs.writeFileSync(path.join(tmp, 'route.js'), source);
  const sample = JSON.parse(cli.match(/--args '([^']+)'\s*\r?\n\s*```/)[1]);
  for (const args of [sample, { layer: 1, width: 7 }, undefined]) {
    const flags = args ? ['--args', JSON.stringify(args)] : [];
    const { value } = snippet('route.js', flags);
    const lines = [];
    const eda = {
      pcb_PrimitivePad: { getAll(layer, net) {
        assert.equal(layer, args?.layer ?? 1);
        assert.equal(net, 'NET');
        return [1, 2].map(n => ({ getState_X: () => n * 100, getState_Y: () => n * 50, getState_PadNumber: () => String(n) }));
      } },
      pcb_PrimitiveLine: { create: (...params) => lines.push(params) }
    };
    const result = await vm.runInNewContext(`(async () => { ${value}\n })()`, { eda });
    assert.equal(result.created, 3);
    assert.equal(lines.length, 3);
    for (const [net, layer, , , , , width] of lines) {
      assert.deepEqual([net, layer, width], ['NET', args?.layer ?? 1, args?.width ?? 10]);
    }
  }
  for (const flags of [['--args'], ['--args', '--pcb'], ['--args', '{bad}']]) {
    assert.match(snippet('route.js', flags, 1).error.message, /--args.*JSON/);
  }
}

async function main() {
  try {
    checkExamples();
    await checkRun();
    console.log(`Documentation examples OK (${help.size} option tables, build, audit, report, offline eda.js run)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
