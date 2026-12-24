// Randomized care-plan builds, looking for crashes and for values that reached the plan
// broken rather than absent.
//
// This exists because fuzzing found two defects the suite and the render check both passed
// over. A single roman numeral in the condition table made Math.max return NaN, so the plan
// printed "ASA undefined" and, less visibly, asa.asa >= 3 evaluated false and a genuinely
// ASA IV patient got a full propofol induction dose. Nothing asserted on that patient, and
// "ASA undefined" is a string that renders perfectly well, so neither existing gate noticed.
//
// Usage:  node scripts/fuzz-care-plan.mjs [--cases=6000] [--seed=12345]
// Exit 0 clean, 1 on a crash or a broken value, 2 on a harness failure.

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fs = require('fs');

const arg = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith('--' + name + '='));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
const CASES = arg('cases', 6000);
// Deterministic by default so a failure can be reproduced from the reported seed.
const SEED = arg('seed', Math.floor(Math.random() * 2 ** 31));

let E, data;
try {
  E = require(new URL('../care-plan/assets/care-plan-engine.js', import.meta.url).pathname);
  const j = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url).pathname));
  const c = j('conditions.json');
  data = { conditions: c.conditions, systems: c.systems, surgeries: j('surgeries.json').surgeries,
    rules: j('rules.json').rules, sources: j('sources.json').sources,
    medClasses: j('med-classes.json').medClasses, drugs: j('drugs.json').drugs,
    physiology: j('physiology.json') };
} catch (e) {
  console.error('HARNESS FAILURE: could not load the engine or its data: ' + e.message);
  process.exit(2);
}

// mulberry32: small, seeded, good enough to shuffle inputs and exactly reproducible.
let state = SEED >>> 0;
const rnd = () => {
  state = (state + 0x6D2B79F5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const R = n => Math.floor(rnd() * n);
const pick = a => a[R(a.length)];

const CONDS = data.conditions.map(c => c.id);
const MEDS = data.medClasses.map(m => m.id);
const SURG = data.surgeries.map(s => s.id);

// A value that is present but broken. An absent dose is a deliberate pediatric block and is
// not a defect; "undefined kg" or "ASA undefined" is a computation that failed silently.
const BROKEN = [
  [/NaN/, 'NaN'],
  [/\bInfinity\b/, 'Infinity'],
  [/undefined (kg|mg|mcg|mL|years|months)/, 'undefined with a unit'],
  [/ASA undefined/, 'ASA undefined'],
  [/BMI is (undefined|NaN)/, 'BMI undefined'],
  [/\bnull (kg|mg|mcg)\b/, 'null with a unit'],
];

const caseFor = () => {
  const months = R(3) === 0;
  return {
    // Blanks and nonsense are deliberate: the form hands the engine raw strings.
    age: R(8) === 0 ? '' : String(months ? R(24) : R(95)),
    ageUnit: months ? 'months' : 'years',
    sex: pick(['', 'male', 'female']),
    height: R(6) === 0 ? '' : String(40 + R(150)),
    heightUnit: pick(['cm', 'in']),
    weight: R(6) === 0 ? '' : String(2 + R(180)),
    weightUnit: pick(['kg', 'lb']),
    surgeryId: pick(SURG),
    conditions: Array.from({ length: R(8) }, () => pick(CONDS)),
    meds: Array.from({ length: R(7) }, () => pick(MEDS)),
    emergency: R(5) === 0,
    asaOverride: pick([null, '1', '2', '3', '4', '5', 'III', 'IV']),
    airway: {},
  };
};

let crashes = 0, broken = 0;
const examples = [];
for (let i = 0; i < CASES; i++) {
  const input = caseFor();
  try {
    const out = JSON.stringify(E.buildPlan(input, data));
    for (const [re, label] of BROKEN) {
      const m = re.exec(out);
      if (!m) continue;
      broken++;
      if (examples.length < 8) {
        const at = Math.max(0, m.index - 70);
        examples.push({ label, input, context: out.slice(at, m.index + 70).replace(/\\"/g, '"') });
      }
      break;
    }
  } catch (e) {
    crashes++;
    if (examples.length < 8) examples.push({ label: 'crash: ' + e.message, input, context: '' });
  }
}

console.log('Fuzzed ' + CASES + ' care plans (seed ' + SEED + '): ' +
  crashes + ' crash(es), ' + broken + ' with a broken value.');
for (const ex of examples) {
  console.log('\n[' + ex.label + ']');
  console.log('  input: ' + JSON.stringify(ex.input));
  if (ex.context) console.log('  near:  ...' + ex.context + '...');
}
if (crashes || broken) {
  console.log('\nReproduce this exact run with:  node scripts/fuzz-care-plan.mjs --cases=' +
    CASES + ' --seed=' + SEED);
  process.exit(1);
}
