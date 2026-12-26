// Lists every dose on a care plan card that deliberately differs from one of its own sources.
//
// Why this exists: five figures in this tool now show less than the source they are cited
// against, in every case because the textbooks or the label's own kinetic data disagree with
// the label's stated range. Each one is explained in the card's note and pinned by a test,
// but prose is not queryable. A reviewer, a preceptor or a future maintainer should be able
// to ask "which numbers here differ from the label, and why" and get the list in one place
// rather than reading every note.
//
// A deviation is recorded on a use as:
//   deviation: { from: <source id>, stated: <what that source says>,
//                shown: <what the card shows>, why: <the reasoning> }
//
// Exits 0 always. This is a register, not a gate.
//
// Usage:  node scripts/report-deviations.mjs [--brief]
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fs = require('fs');

const read = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url).pathname));
const drugs = read('drugs.json').drugs;
const byId = Object.fromEntries(read('sources.json').sources.map(s => [s.id, s]));
const brief = process.argv.includes('--brief');

const rows = [];
for (const d of drugs)
  for (const group of ['uses', 'pedUses'])
    for (const u of d[group] || [])
      if (u.deviation) rows.push({ drug: d.id, group, label: u.label || '', ...u.deviation });

if (!rows.length) { console.log('No recorded deviations.'); process.exit(0); }

const wrap = (text, width, indent) => {
  const out = []; let line = '';
  for (const word of text.split(' ')) {
    if ((line + ' ' + word).trim().length > width) { out.push(line.trim()); line = word; }
    else line += ' ' + word;
  }
  if (line.trim()) out.push(line.trim());
  return out.map(l => indent + l).join('\n');
};

console.log(`Doses that deliberately differ from one of their own sources: ${rows.length}\n`);
for (const r of rows) {
  const src = byId[r.from];
  const who = src ? (src.org || src.title || r.from) : r.from + ' (UNKNOWN SOURCE)';
  console.log(`${r.drug} — ${r.label}${r.group === 'pedUses' ? '  [pediatric]' : ''}`);
  console.log(`   source   ${who}`);
  console.log(`   states   ${r.stated}`);
  console.log(`   shows    ${r.shown}`);
  if (!brief) console.log(wrap(r.why, 86, '   '));
  console.log('');
}
// Group by publisher, not by source id: several FDA label entries share one publisher and
// would otherwise be listed as separate one-line rows that all read "FDA label".
const byPublisher = {};
for (const r of rows) {
  const src = byId[r.from];
  const who = src ? (src.org || src.title || r.from) : r.from + ' (UNKNOWN SOURCE)';
  (byPublisher[who] = byPublisher[who] || new Set()).add(r.from);
}
const counts = {};
for (const r of rows) {
  const src = byId[r.from];
  counts[src ? (src.org || src.title || r.from) : r.from + ' (UNKNOWN SOURCE)'] =
    (counts[src ? (src.org || src.title || r.from) : r.from + ' (UNKNOWN SOURCE)'] || 0) + 1;
}
console.log('By publisher:');
for (const [who, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
  const ids = [...byPublisher[who]].sort();
  console.log(`  ${String(n).padStart(2)}  ${who}  (${ids.join(', ')})`);
}
