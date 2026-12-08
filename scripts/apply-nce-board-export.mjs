// Apply a staging export (export_bank_v2.py) to the NCE Board Questions course.
// Updates questions.json, the manifest's count and sets, the Studio page counts,
// the browser test's expected total and the build id. Prints "unchanged" and
// exits 0 without writing when the export matches what is live.
import fs from 'node:fs';
import assert from 'node:assert/strict';
const [exportPath, buildId] = process.argv.slice(2);
assert.ok(exportPath && buildId, 'usage: apply-nce-board-export.mjs <export.json> <build-id>');
const root = 'nce/board-questions/';
const data = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
assert.ok(Array.isArray(data.questions) && data.questions.length > 0, 'Export has no questions');
assert.equal(data.questions.length, data.count, 'Export count mismatch');
const leftOut = Array.isArray(data.meta.left_out) ? data.meta.left_out.length : (data.meta.left_out_count ?? 0);
delete data.meta.left_out;
data.meta.left_out_count = leftOut;
const current = JSON.parse(fs.readFileSync(root + 'questions.json', 'utf8'));
const same = JSON.stringify(current.questions) === JSON.stringify(data.questions);
if (same) { console.log('unchanged'); process.exit(0); }
const oldCount = current.count, count = data.count;
// Never shrink the course by more than a quarter in one refresh: a broken export
// or database problem must not empty the course students use.
assert.ok(count >= Math.ceil(oldCount * 0.75), `Refusing to drop from ${oldCount} to ${count} questions in one refresh`);
fs.writeFileSync(root + 'questions.json', JSON.stringify(data, null, 1));
const sets = [...new Set(data.questions.map(q => q.set))].sort((a, b) => a - b);
const manifest = JSON.parse(fs.readFileSync(root + 'banks.json', 'utf8'));
Object.assign(manifest.studioSources[0], {count, sets, setLabels: data.meta.setLabels});
manifest.contentTaxonomy.topics = sets.map(set => data.meta.setLabels[String(set)]);
fs.writeFileSync(root + 'banks.json', JSON.stringify(manifest, null, 2) + '\n');
let studio = fs.readFileSync(root + 'studio.html', 'utf8');
for (const [from, to] of [[`· ${oldCount} AI-generated`, `· ${count} AI-generated`], [`complete ${oldCount}-question pool`, `complete ${count}-question pool`],
  [`all ${oldCount} questions`, `all ${count} questions`], [`${oldCount} questions available`, `${count} questions available`]]) {
  assert.ok(studio.includes(from), 'Studio page text not found: ' + from);
  studio = studio.split(from).join(to);
}
fs.writeFileSync(root + 'studio.html', studio);
const spec = 'tests/e2e/nce-board-questions.spec.js';
const e2e = fs.readFileSync(spec, 'utf8');
assert.ok(e2e.includes(`total:${oldCount},`), 'Browser test total not found');
fs.writeFileSync(spec, e2e.replace(`total:${oldCount},`, `total:${count},`));
fs.writeFileSync('equipment/build.json', JSON.stringify({build: buildId}, null, 2) + '\n');
const ids = new Set(current.questions.map(q => q.id)), next = new Set(data.questions.map(q => q.id));
const added = [...next].filter(id => !ids.has(id)).length, removed = [...ids].filter(id => !next.has(id)).length;
console.log(`changed ${oldCount} -> ${count} (added ${added}, removed ${removed})`);
