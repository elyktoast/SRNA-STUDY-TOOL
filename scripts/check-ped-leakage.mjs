// Scans pediatric plans for adult-only content. Adult defaults reached children in
// five separate places (ventilator rate, CO2 target, antibiotic bands, adult risk
// scores, a predicted-body-weight label), each found by hand. This finds them.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const E = require(new URL('../care-plan/assets/care-plan-engine.js', import.meta.url).pathname);
const fs = require('fs');
const j = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url).pathname));
const c = j('conditions.json');
const data = { conditions: c.conditions, systems: c.systems, surgeries: j('surgeries.json').surgeries,
  rules: j('rules.json').rules, sources: j('sources.json').sources, medClasses: j('med-classes.json').medClasses,
  drugs: j('drugs.json').drugs, physiology: j('physiology.json') };

// Phrases that should never appear in a child's plan, except where the plan is
// explicitly explaining that the adult thing does not apply.
const ADULT_ONLY = [
  [/predicted body weight/i, 'adult weight formula'],
  [/\bideal body weight\b/i, 'adult weight formula'],
  [/\blean (body )?weight\b/i, 'adult weight formula'],
  [/adjusted body weight/i, 'adult weight formula'],
  [/STOP-?BANG/i, 'adult OSA score'],
  [/\bRCRI\b/i, 'adult cardiac risk index'],
  [/\bApfel\b/i, 'adult PONV score'],
  [/Cefazolin (1|2|3) ?g\b/i, 'adult antibiotic weight band'],
  [/Clindamycin 900 ?mg/i, 'adult antibiotic dose'],
  [/\bRate 10 to 14\b/, 'adult ventilator rate'],
  [/age over 55|age over 50/i, 'adult age criterion'],
  // Prose that hands a child an adult figure without branching. The bronchospasm card
  // never branched on ped at all, so a two-week-old's plan read "5 mg nebulized in adults"
  // and "Ketamine 20 mg bolus in adults". The list above is all specific strings, so none
  // of it matched; these catch the shape instead of the instance.
  // Must require an actual dose figure: plenty of good pediatric text mentions adults for
  // contrast ("the same range as adults", "higher in children than adults"), and a bare
  // /in adults/ flagged 40 of those on the first run.
  [/\d\s*(mg|mcg|g|units?|mL)\b[^.;]{0,30}\bin adults\b/i, 'adult dose figure stated on a child plan'],
];
// A hit is excused when the sentence containing it is telling the reader the adult
// thing does not apply here.
const EXCUSED = /not (shown|used|applicable|a newborn figure)|do not use the adult|adult ones|cannot be assessed|are adult formulas|adult-validated|not a newborn|in place of IBW|against a correct|rather than Apfel|is an adult instrument|in an adult/i;

const CASES = [
  ['neonate 2wk',   { age: '0.5', ageUnit: 'months', weight: '3.5', height: '50',  surgeryId: 'ex_lap' }],
  ['infant 4mo',    { age: '4',   ageUnit: 'months', weight: '6.5', height: '63',  surgeryId: 'ex_lap' }],
  ['toddler 2y',    { age: '2',   ageUnit: 'years',  weight: '12',  height: '86',  surgeryId: 'tonsillectomy_ped' }],
  ['child 4y',      { age: '4',   ageUnit: 'years',  weight: '17',  height: '102', surgeryId: 'tonsillectomy_ped' }],
  ['child 8y OSA',  { age: '8',   ageUnit: 'years',  weight: '26',  height: '128', surgeryId: 'tonsillectomy_ped', conditions: ['osa'] }],
  ['teen 14y',      { age: '14',  ageUnit: 'years',  weight: '125', height: '175', surgeryId: 'ex_lap' }],
  ['neonate crises', { age: '0.5', ageUnit: 'months', weight: '3.5', height: '50',  surgeryId: 'ex_lap',
    conditions: ['asthma', 'anaphylaxis_hx', 'mh_personal'] }],
  ['child 6y crises', { age: '6',  ageUnit: 'years',  weight: '21',  height: '116', surgeryId: 'ex_lap',
    conditions: ['asthma', 'anaphylaxis_hx', 'long_qt'] }],
  ['teen 17y crises', { age: '17', ageUnit: 'years',  weight: '70',  height: '175', surgeryId: 'ex_lap',
    conditions: ['asthma', 'anaphylaxis_hx'] }],
];

// Walk every string in the plan, keeping the path so a hit can be located.
const strings = (o, path, out) => {
  if (o == null) return;
  if (Array.isArray(o)) return o.forEach((v, i) => strings(v, path + '[' + i + ']', out));
  if (typeof o === 'object') return Object.keys(o).forEach(k => strings(o[k], path ? path + '.' + k : k, out));
  if (typeof o === 'string' && o.length > 3) out.push({ path, value: o });
};

let hits = 0;
for (const [label, over] of CASES) {
  const plan = E.buildPlan({ sex: 'female', conditions: [], meds: [], airway: {}, ...over }, data);
  if (!plan || !plan.ped) { console.log(label + ': NOT classified pediatric, skipping'); continue; }
  const vals = []; strings(plan, '', vals);
  const found = [];
  for (const v of vals) {
    for (const [re, why] of ADULT_ONLY) {
      if (!re.test(v.value)) continue;
      // Check the sentence around the match, not the whole field.
      const sentence = (v.value.split(/(?<=[.;])\s+/).find(s => re.test(s)) || v.value);
      if (EXCUSED.test(sentence)) continue;
      found.push({ why, path: v.path, text: sentence.trim().slice(0, 130) });
    }
  }
  if (found.length) {
    hits += found.length;
    console.log('\n' + label + ': ' + found.length + ' adult-only hit(s)');
    for (const f of found) console.log('  [' + f.why + '] ' + f.path + '\n      "' + f.text + '"');
  } else {
    console.log(label + ': clean');
  }
}
console.log('\n' + (hits ? hits + ' adult-only item(s) reaching pediatric plans' : 'No adult-only content in any pediatric plan.'));
process.exit(hits ? 1 : 0);
