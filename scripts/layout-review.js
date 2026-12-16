#!/usr/bin/env node
'use strict';
/**
 * layout-review.js — review declared placement/routing intents.
 *
 *   node scripts/layout-review.js --design design.json [--geometry geometry.json] [--json] [--strict]
 *
 * Without --geometry it runs `build.js --geometry` in a child process; no project
 * is written. Exit 1 on any error finding (or on warnings with --strict).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const D = require('./lib/design');
const { review, RULES } = require('./lib/layout-review');
const { parseArgs, printHelp, die } = require('./lib/utils');

const SCHEMA = [
  { name: 'design', desc: 'design.json file' },
  { name: 'geometry', desc: 'geometry JSON from `build.js --geometry` (default: run it)' },
  { name: 'json', desc: 'machine-readable output', hasValue: false },
  { name: 'strict', desc: 'treat warnings as errors', hasValue: false },
  { name: 'rules', desc: 'print the rule table and exit', hasValue: false }
];

function loadGeometry(designFile) {
  const r = spawnSync(process.execPath, [
    path.join(__dirname, 'build.js'), '--design', designFile,
    '--dir', path.join(os.tmpdir(), `eprj3-layout-review-${process.pid}`), '--geometry', '--quiet'
  ], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  if (r.status !== 0) die(`build.js --geometry failed:\n${r.stderr || r.stdout}`);
  const text = (r.stdout || '').trim();
  const start = text.indexOf('{');
  if (start < 0) die('build.js --geometry produced no JSON');
  return JSON.parse(text.slice(start));
}

function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    printHelp('layout-review.js [options]', SCHEMA);
    return;
  }
  const { opts } = parseArgs(argv, SCHEMA);
  if (opts.rules) {
    for (const [code, r] of Object.entries(RULES)) console.log(`${code}  ${r.level.padEnd(5)}  ${r.text}`);
    return;
  }
  if (!opts.design) die('Missing required option: --design');
  const design = D.readDesign(opts.design);
  const geometry = opts.geometry ? JSON.parse(fs.readFileSync(opts.geometry, 'utf8')) : loadGeometry(opts.design);
  const r = review(design, geometry);
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const f of r.findings) {
      const out = f.level === 'error' ? console.error : console.log;
      out(`${f.level === 'error' ? 'error' : 'warn'} ${f.code}: ${f.msg}`);
      out(`      fix: ${f.fix}`);
    }
    for (const s of r.skipped) console.log(`skip: ${s.reason}`);
    console.log(`layout review: ${r.errors} error(s), ${r.warnings} warning(s), ${r.skipped.length} skipped`);
  }
  if (r.errors || (opts.strict && r.warnings)) process.exit(1);
}

main();
