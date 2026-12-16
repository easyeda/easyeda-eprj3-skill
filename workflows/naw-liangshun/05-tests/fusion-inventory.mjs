import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const root=path.resolve(import.meta.dirname,'..');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'docs/fusion-sources.json'),'utf8'));
assert.ok(manifest.files.length>=16);
for(const file of manifest.files){
  const actual=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,file.target))).digest('hex');
  assert.equal(actual,file.adaptedSha256,'Changed source adaptation: '+file.target);
}
const main=fs.readFileSync(path.join(root,'pcb-agent.mjs'),'utf8');
assert.ok(main.includes('fusionSuggestion(actual,req,rules'));
const skill=fs.readFileSync(path.join(root,'skills/pcb-workflow/SKILL.md'),'utf8');
assert.ok(skill.includes('layout_program') && skill.includes('routing_grid'));
console.log('PASS: '+manifest.files.length+' attributed source files and live workflow entry');
