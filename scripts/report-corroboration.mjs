// Reports how many independent publishers stand behind each dose in the care plan.
//
// The standard this tracks: a figure should rest on two or three sources that say close to
// the same thing, so no single reading of a single table is load-bearing. Independence is
// counted by publisher, not by citation: two Nagelhout tables are one voice, and a textbook
// that quotes a label is not independent corroboration of that label either, though this
// script cannot detect the latter and does not pretend to.
//
// Exits 0 always. This is a report, not a gate: failing a build because a figure has one
// source would block work on drugs that genuinely have only one source.
//
// Usage:  node scripts/report-corroboration.mjs [--list] [--peds]
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fs = require('fs');

const drugs = JSON.parse(fs.readFileSync(new URL('../care-plan/data/drugs.json', import.meta.url).pathname)).drugs;
const sources = JSON.parse(fs.readFileSync(new URL('../care-plan/data/sources.json', import.meta.url).pathname)).sources;
const byId = Object.fromEntries(sources.map(s => [s.id, s]));
const publisher = id => {
  const s = byId[id];
  if (!s) return null;
  // org is the publisher where it is set; otherwise fall back to the title, which at least
  // separates one book from another.
  return s.org || s.title || id;
};

const listing = process.argv.includes('--list');
const pedsOnly = process.argv.includes('--peds');

const rows = [];
for (const d of drugs) {
  const walk = (uses, kind) => {
    for (const u of uses || []) {
      if (u.pedBlocked || u.useAdult) continue;               // not a dose claim
      if (!u.perKg && !u.rate && u.fixed === undefined) continue;
      const voices = [...new Set((u.src || []).map(publisher).filter(Boolean))];
      rows.push({ drug: d.id, kind, label: u.label || u.use, n: voices.length,
        offLabel: !!(u.offLabelPed || u.offLabel), voices });
    }
  };
  walk(d.uses, 'adult');
  walk(d.pedUses, 'pediatric');
}

const scope = pedsOnly ? rows.filter(r => r.kind === 'pediatric') : rows;
const dist = {};
for (const r of scope) dist[r.n] = (dist[r.n] || 0) + 1;

console.log('Dose entries' + (pedsOnly ? ' (pediatric only)' : '') + ': ' + scope.length);
for (const k of Object.keys(dist).sort())
  console.log('  ' + k + ' independent publisher(s): ' + dist[k] +
    '  (' + Math.round(dist[k] / scope.length * 100) + '%)');

const thin = scope.filter(r => r.n <= 1);
const thinOff = thin.filter(r => r.offLabel);
console.log('');
console.log('Resting on a single publisher: ' + thin.length +
  ', of which off-label: ' + thinOff.length);
console.log('Off-label entries are the ones to fix first: there is no label underneath them,');
console.log('so a single textbook or chart is the only thing standing behind the figure.');

if (listing) {
  const show = rs => rs.forEach(r => console.log('   ' + r.drug.padEnd(18) +
    r.kind.padEnd(11) + r.label.slice(0, 34).padEnd(36) + (r.voices[0] || '(none)').slice(0, 40)));
  if (thinOff.length) { console.log('\nOff-label, single publisher:'); show(thinOff); }
  const thinOn = thin.filter(r => !r.offLabel);
  if (thinOn.length) { console.log('\nLabeled, single publisher:'); show(thinOn); }
}
