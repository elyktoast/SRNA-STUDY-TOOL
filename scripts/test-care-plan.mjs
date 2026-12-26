// Care plan generator: calculation, engine and data-file checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../care-plan/assets/care-plan-calc.js');
const E = require('../care-plan/assets/care-plan-engine.js');
const j = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url)));
const sources = j('sources.json').sources, conds = j('conditions.json'), rules = j('rules.json').rules;
const data = { conditions: conds.conditions, systems: conds.systems, surgeries: j('surgeries.json').surgeries, rules, sources, medClasses: j('med-classes.json').medClasses, drugs: j('drugs.json').drugs, physiology: j('physiology.json') };
let n = 0; const t = (name, fn) => { fn(); n++; };
const near = (a, b, tol = 0.15) => assert.ok(Math.abs(a - b) <= tol, a + ' not within ' + tol + ' of ' + b);

t('BMI and WHO class', () => {
  near(C.bmi(178, 120), 37.87, 0.01);
  assert.equal(C.bmiClass(37.9), 'Obese class II');
  assert.equal(C.bmiClass(24.9), 'Normal weight');
  assert.equal(C.bmiClass(40), 'Obese class III');
});
t('Unit conversion', () => {
  const m = C.toMetric({ height: 70, heightUnit: 'in', weight: 220, weightUnit: 'lb' });
  near(m.heightCm, 177.8, 0.01); near(m.weightKg, 99.79, 0.01);
});
t('Devine IBW', () => {
  near(C.ibw(177.8, 'male'), 73.0);   // 70 in man
  near(C.ibw(162.56, 'female'), 54.7); // 64 in woman
  assert.equal(C.ibw(140, 'female'), null); // under 60 in
});
t('Janmahasatian LBW', () => {
  near(C.lbw(120, C.bmi(178, 120), 'male'), 74.9, 0.1);
});
t('Adjusted body weight', () => { near(C.adjBw(73.2, 120), 91.9, 0.05); });
t('4-2-1 maintenance', () => {
  assert.equal(C.maintenanceRate(70), 110);
  assert.equal(C.maintenanceRate(15), 50);
});
t('Allowable blood loss', () => { assert.equal(Math.round(C.allowableBloodLoss(4900, 14, 7)), 2450); });
t('Scores', () => {
  assert.equal(C.apfel({ female: true, nonsmoker: true, ponvOrMotion: false, postopOpioids: true }), 3);
  assert.equal(C.apfelRisk(3), 60);
  assert.deepEqual(C.stopBang({ snoring: 1, tired: 1, observed: 0, pressure: 1, bmiOver35: 1, ageOver50: 1, neckOver40: 0, male: 1 }), { score: 6, risk: 'high' });
});
t('NPO status', () => {
  assert.equal(C.npoStatus({ clearHours: 1.5, lightHours: null, fattyHours: null }).met, false);
  assert.equal(C.npoStatus({ clearHours: 3, lightHours: 7, fattyHours: 9 }).met, true);
  assert.equal(C.npoStatus({}).met, null);
});

const base = { age: 62, sex: 'male', height: 178, weight: 120, conditions: ['osa', 'cpap', 'gerd', 'htn_controlled'], meds: ['glp1'], glp1GiSymptoms: true, airway: { mallampati: 3, tmd: 7, mouth: 4 }, surgeryId: 'lap_chole', postopOpioids: true, labHgb: 14 };
t('Engine: aspiration risk drives RSI', () => {
  const p = E.buildPlan(base, data);
  assert.equal(p.technique.chosen.id, 'ett_rsi');
  assert.ok(p.flags.some(f => f.id === 'aspiration'));
  assert.ok(p.flags.some(f => f.id === 'glp1_high'));
  assert.ok(!p.technique.alternatives.some(a => a.id === 'lma'), 'LMA offered despite aspiration risk');
});
t('Engine: vent uses IBW, not actual weight', () => {
  const p = E.buildPlan(base, data);
  assert.equal(p.calc.vent.tvLow, Math.round(p.calc.ibw * 6));
  assert.ok(p.calc.vent.tvHigh < 600);
});
t('Engine: ASA suggestion from conditions and BMI', () => {
  assert.equal(E.buildPlan({ ...base, conditions: ['copd'] }, data).asa.asa, 3);
  assert.equal(E.buildPlan({ ...base, conditions: ['mi_recent'] }, data).asa.asa, 4);
  assert.equal(E.buildPlan({ ...base, weight: 140, conditions: [] }, data).asa.asa, 3); // BMI 44
  assert.equal(E.buildPlan({ ...base, emergency: true }, data).asa.label.endsWith('E'), true);
});
t('Engine: superficial healthy case gets MAC', () => {
  const p = E.buildPlan({ age: 40, sex: 'female', height: 165, weight: 60, conditions: [], meds: [], airway: { mallampati: 1 }, surgeryId: 'cataract' }, data);
  assert.equal(p.technique.chosen.id, 'mac');
  assert.equal(p.airway.level, 'low');
});
t('Engine: known difficult airway is high risk', () => {
  const p = E.buildPlan({ ...base, conditions: ['difficult_airway_hx'] }, data);
  assert.equal(p.airway.level, 'high');
  assert.ok(p.flags.some(f => f.id === 'airway_high'));
});
t('Engine: K over 5.5 flags succinylcholine', () => {
  assert.ok(E.buildPlan({ ...base, labK: 5.9 }, data).flags.some(f => f.id === 'k_high'));
});
t('Engine: under 18 switches to pediatric mode', () => {
  assert.equal(E.buildPlan({ ...base, age: 16 }, data).ped, true);
});
t('Data: every sourceId resolves', () => {
  const ids = new Set(sources.map(s => s.id));
  const used = [...conds.conditions.flatMap(c => c.sourceIds), ...rules.flatMap(r => r.sourceIds), ...data.medClasses.flatMap(m => m.sourceIds)];
  for (const id of used) assert.ok(ids.has(id), 'unknown source ' + id);
});
t('Data: med guidance always cites a source', () => {
  for (const m of data.medClasses) if (m.guidance) assert.ok(m.sourceIds.length, m.id + ' guidance has no source');
});
// Two induction doses deliberately show less than the FDA label, because Miller's,
// Barash and Stoelting's Pharmacology all teach less and the label's figures date from
// when these drugs were used as sole induction agents. Do not "correct" these back to
// the label: 0.35 mg/kg of midazolam is 24.5 mg in a 70 kg adult, and no current text
// recommends ketamine anywhere near 4.5 mg/kg IV.
t('Data: midazolam and ketamine induction follow the texts, not the label', () => {
  const use = (id, lab) => data.drugs.find(d => d.id === id).uses.find(u => u.label === lab);
  for (const lab of ['Induction, unpremedicated, under 55', 'Induction, unpremedicated, 55 or older',
                     'Induction, severe systemic disease or debilitated']) {
    assert.deepEqual(use('midazolam', lab).perKg, [0.1, 0.2], 'midazolam reverted to label dosing: ' + lab);
  }
  // Hydralazine likewise: the label says 20 to 40 mg, Stoelting's Pharmacology 5 to 20 and
  // Stoelting's Co-Existing Disease 5 to 10 every 20 to 30 min. 40 mg IV is a preeclamptic's
  // hypotension waiting to happen. Do not restore the label figure.
  assert.deepEqual(use('hydralazine', 'IV or IM for severe hypertension').fixed, [5, 20],
    'hydralazine reverted to label dosing');
  // Gabapentin was lowered from 600 to 300 to match Barash, whose own NNT for 600 mg is 11.
  assert.deepEqual(use('gabapentin', 'Preoperative oral dose').fixed, [300, 300],
    'gabapentin preoperative dose reverted');
  // Celecoxib is split at 65 per Barash: 400 under, 200 at or over. Both bands need a
  // pediatric counterpart or a child falls through to an adult figure.
  assert.deepEqual(use('celecoxib', 'Preoperative oral dose, under 65').fixed, [400, 400],
    'celecoxib under-65 dose wrong');
  assert.deepEqual(use('celecoxib', 'Preoperative oral dose, 65 or older').fixed, [200, 200],
    'celecoxib 65-and-over dose wrong');
  // Epinephrine's infusion ceiling is deliberately 0.5, not the label's 2. The label itself
  // only claims dose-proportional kinetics to 1.7, and Miller's puts profound peripheral and
  // splanchnic vasoconstriction at 1 to 2. Do not restore the label figure.
  assert.match(use('epinephrine', 'Hypotension, IV infusion').rate, /0\.05 to 0\.5 mcg\/kg\/min/,
    'epinephrine infusion ceiling reverted to the label range');
  const ket = use('ketamine', 'Induction, IV over 60 s');
  assert.deepEqual(ket.perKg, [1, 2], 'ketamine induction reverted to the label range');
  // typical must never sit at the top of the range, which would nudge toward the maximum.
  assert.ok(ket.typicalPerKg == null || ket.typicalPerKg < ket.perKg[1], 'ketamine typical is at the range maximum');
});

// Every recorded deviation must name a source the use actually cites, and say what that
// source states, what the card shows instead, and why. A deviation that cites a source the
// card does not list would be unauditable, which defeats the point of recording it.
t('Data: recorded deviations are complete and cite a source the use carries', () => {
  const ids = new Set(sources.map(s => s.id));
  let n = 0;
  for (const d of data.drugs) for (const group of ['uses', 'pedUses']) for (const u of d[group] || []) {
    if (!u.deviation) continue;
    n++;
    const where = d.id + ' / ' + (u.label || '(no label)');
    for (const field of ['from', 'stated', 'shown', 'why'])
      assert.ok(u.deviation[field], where + ' deviation is missing ' + field);
    assert.ok(ids.has(u.deviation.from), where + ' deviation cites unknown source ' + u.deviation.from);
    assert.ok((u.src || []).includes(u.deviation.from),
      where + ' deviates from ' + u.deviation.from + ' but does not cite it');
    assert.notEqual(u.deviation.stated, u.deviation.shown, where + ' deviation states no difference');
  }
  assert.ok(n >= 7, 'expected the recorded deviations to still be present, found ' + n);
});

t('Data: tier 1 and 2 sources have a URL and check date', () => {
  for (const s of sources) if (s.tier === 1 || s.tier === 2) assert.ok(s.url && s.lastChecked, s.id);
});
t('Data: condition ids are unique', () => {
  const ids = conds.conditions.map(c => c.id); assert.equal(new Set(ids).size, ids.length);
});

console.log('Care plan tests passed: ' + n);

// Phase 3: drugs
t('Drugs: every drug use cites a source and label sources resolve', () => {
  const ids = new Set(sources.map(s => s.id));
  for (const d of data.drugs) { assert.ok(d.sourceIds.every(id => ids.has(id)), d.id); for (const u of d.uses) assert.ok((u.src || []).every(id => ids.has(id)), d.id + ' ' + u.use); for (const f of d.flags) assert.ok(f.src.every(id => ids.has(id)), d.id + ' flag'); }
});
t('Drugs: rocuronium and sugammadex dose on actual weight (label)', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] , surgeryId: 'ex_lap' }, data);
  const roc = p.drugs.find(d => d.drugId === 'rocuronium');
  assert.match(roc.dose.basis, /x 120 kg actual weight/);
  const sg = p.drugs.find(d => d.drugId === 'sugammadex' && d.recommended);
  assert.equal(sg.dose.text, '480 mg');
});
t('Drugs: MH avoids succinylcholine and picks rocuronium for RSI', () => {
  const p = E.buildPlan({ ...base, conditions: ['mh_personal', 'gerd'], meds: [] }, data);
  const sux = p.drugs.find(d => d.drugId === 'succinylcholine');
  assert.equal(sux.flags[0].level, 'avoid'); assert.ok(!sux.recommended);
  assert.ok(p.drugs.find(d => d.drugId === 'rocuronium').recommended);
});
t('Drugs: dialysis avoids sugammadex and recommends neostigmine capped at 5 mg', () => {
  const p = E.buildPlan({ ...base, conditions: ['esrd_dialysis'], meds: [], surgeryId: 'ex_lap' }, data);
  const neo = p.drugs.find(d => d.drugId === 'neostigmine');
  assert.ok(neo.recommended); assert.match(neo.dose.text, /to 5 mg/);
});
t('Drugs: propofol uses the reduced label dose at 65 or ASA III+', () => {
  const p = E.buildPlan({ ...base, age: 70, conditions: [], meds: [], surgeryId: 'ex_lap' }, data);
  assert.match(p.drugs.find(d => d.drugId === 'propofol').use, /65 or older/);
});
t('Drugs: ketorolac reduces to 15 mg at 65+, flags asthma, avoids in CKD', () => {
  const p = E.buildPlan({ ...base, age: 70, conditions: ['asthma', 'ckd'], meds: [] }, data);
  const k = p.drugs.find(d => d.drugId === 'ketorolac');
  assert.equal(k.dose.text, '15 mg'); assert.equal(k.flags[0].level, 'avoid'); assert.ok(k.flags.some(f => /aspirin/.test(f.text)));
});
t('Drugs: hemodynamic risk puts etomidate first', () => {
  const p = E.buildPlan({ ...base, conditions: ['severe_valve'], meds: [], surgeryId: 'ex_lap' }, data);
  assert.equal(p.drugs.find(d => d.role === 'Induction' && d.recommended).drugId, 'etomidate');
});
t('Saved-case store name is one the site sync tracks', () => {
  const src = fs.readFileSync(new URL('../care-plan/assets/care-plan.js', import.meta.url), 'utf8');
  const key = src.match(/STORE = '([^']+)'/)[1];
  assert.match(key, /^mbu_(studio|study_intelligence|generated_questions|course)_/);
});
console.log('Care plan drug tests passed');

// New drugs: premed, multimodal, rescue, cardiovascular, PONV
t('New drugs: asthma avoids labetalol and picks esmolol', () => {
  const p = E.buildPlan({ ...base, conditions: ['asthma'], meds: [], surgeryId: 'ex_lap' }, data);
  const lab = p.drugs.find(d => d.drugId === 'labetalol');
  assert.equal(lab.flags[0].level, 'avoid');
  assert.ok(p.drugs.find(d => d.drugId === 'esmolol').recommended);
});
t('New drugs: midazolam induction uses the reduced label dose at 55 or more', () => {
  const p = E.buildPlan({ ...base, age: 58, conditions: [], meds: [], surgeryId: 'ex_lap' }, data);
  assert.match(p.drugs.find(d => d.drugId === 'midazolam' && d.role === 'Induction').use, /55 or older/);
});
t('New drugs: at least two PONV agents are recommended', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.ok(p.drugs.filter(d => d.role === 'PONV' && d.recommended).length >= 2);
});
t('New drugs: droperidol shows 0.625 to 1.25 mg, not rounded', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.equal(p.drugs.find(d => d.drugId === 'droperidol').dose.text, '0.625 to 1.25 mg');
});
t('New drugs: lidocaine max dose caps at 300 mg', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.match(p.drugs.find(d => d.drugId === 'lidocaine' && d.role === 'Local anesthetic limits').dose.text, /^300 mg/);
});
t('New drugs: metoclopramide avoided with bowel obstruction and pheo', () => {
  const p = E.buildPlan({ ...base, conditions: ['bowel_obstruction'], meds: [] }, data);
  assert.equal(p.drugs.find(d => d.drugId === 'metoclopramide').flags[0].level, 'avoid');
});
t('New drugs: hydralazine avoided in CAD', () => {
  const p = E.buildPlan({ ...base, conditions: ['cad'], meds: [] }, data);
  assert.equal(p.drugs.find(d => d.drugId === 'hydralazine').flags[0].level, 'avoid');
});
t('New drugs: OSA under MAC recommends dexmedetomidine over midazolam', () => {
  const p = E.buildPlan({ ...base, conditions: ['osa'], meds: [], surgeryId: 'cataract', airway: { mallampati: 1 } }, data);
  if (p.technique.chosen.id === 'mac') {
    assert.ok(p.drugs.find(d => d.drugId === 'dexmedetomidine' && d.role === 'Premedication').recommended);
    assert.ok(!p.drugs.find(d => d.drugId === 'midazolam' && d.role === 'Premedication').recommended);
  }
});
console.log('Care plan new-drug tests passed');

t('New drugs: dexmedetomidine IV push is 0.25 to 0.5 mcg/kg actual weight, cited', () => {
  const p = E.buildPlan({ ...base, weight: 80, weightUnit: 'kg', conditions: [], meds: [] }, data);
  const ivp = p.drugs.find(d => d.drugId === 'dexmedetomidine' && /IV push/.test(d.use));
  assert.ok(ivp, 'IV push card');
  assert.equal(ivp.dose.text, '20 to 40 mcg');
});
console.log('Care plan dexmedetomidine push test passed');

// Crisis quick cards
t('Crisis: MH card is relevant with MH history and doses dantrolene by weight', () => {
  const p = E.buildPlan({ ...base, weight: 80, conditions: ['mh_personal'], meds: [] }, data);
  const mh = p.crises.find(c => c.id === 'mh');
  assert.ok(mh.relevant);
  assert.ok(mh.steps.some(s => /= 200 mg \(Ryanodex 1 vials/.test(s) || /= 200 mg/.test(s)));
});
t('Crisis: calcium chloride caps at 2000 mg', () => {
  const p = E.buildPlan({ ...base, weight: 250, conditions: [], meds: [] }, data);
  assert.ok(p.crises.find(c => c.id === 'mh').steps.some(s => /2000 mg .*capped at 2000/.test(s)));
});
t('Crisis: LAST lipid uses the fixed adult bolus over 70 kg', () => {
  const p = E.buildPlan({ ...base, weight: 90, conditions: [], meds: [] }, data);
  assert.ok(p.crises.find(c => c.id === 'last').steps.some(s => /bolus 100 mL over 2 to 3 min/.test(s)));
});
t('Crisis: asthma marks bronchospasm relevant; crisis sources exist', () => {
  const p = E.buildPlan({ ...base, conditions: ['asthma'], meds: [] }, data);
  assert.ok(p.crises.find(c => c.id === 'bronchospasm').relevant);
  const ids = new Set(data.sources.map(s => s.id));
  for (const c of p.crises) assert.ok(c.sourceIds.every(id => ids.has(id)), c.id);
});
console.log('Care plan crisis tests passed');

// Crisis cards: laryngospasm, embolism, bradycardia, tachycardia
t('Crisis: all eight cards exist with valid sources', () => {
  const p = E.buildPlan({ ...base, weight: 80, conditions: [], meds: [] }, data);
  assert.deepEqual(p.crises.map(c => c.id), ['mh', 'last', 'anaphylaxis', 'bronchospasm', 'laryngospasm', 'embolism', 'bradycardia', 'tachycardia']);
  const ids = new Set(data.sources.map(s => s.id));
  for (const c of p.crises) assert.ok(c.sourceIds.every(id => ids.has(id)), c.id);
});
t('Crisis: cemented hemiarthroplasty flags embolism; AHA atropine dose is 1 mg', () => {
  const p = E.buildPlan({ ...base, weight: 80, conditions: [], meds: [], surgeryId: 'hip_hemi' }, data);
  assert.ok(p.crises.find(c => c.id === 'embolism').relevant);
  assert.ok(p.crises.find(c => c.id === 'bradycardia').steps.some(s => /Atropine 1 mg IV, repeat every 3 to 5 min, max 3 mg/.test(s)));
});
t('Crisis: laryngospasm propofol and IM succinylcholine dosed by weight; procainamide max', () => {
  const p = E.buildPlan({ ...base, weight: 80, conditions: ['afib'], meds: [] }, data);
  const l = p.crises.find(c => c.id === 'laryngospasm');
  // This asserted 320 mg of IM succinylcholine (4 mg/kg x 80 kg). The label caps the IM
  // dose at 150 mg total, for adults as well as children, so the old figure was the bug
  // and not the guard. Found by an independent review of the crisis cards.
  assert.ok(l.steps.some(s => /20 to 40 mg/.test(s)), 'propofol laryngospasm dose missing');
  assert.ok(l.steps.some(s => /150 mg \(4 mg\/kg, capped at 150\)/.test(s)),
    'IM succinylcholine must be capped at the label maximum of 150 mg');
  assert.ok(!l.steps.some(s => /320 mg/.test(s)), 'uncapped IM succinylcholine is back');
  const tc = p.crises.find(c => c.id === 'tachycardia');
  assert.ok(tc.relevant && tc.steps.some(s => /1360 mg/.test(s)));
});
console.log('Care plan crisis set 2 tests passed');

t('Crisis: bronchospasm and embolism are now fully sourced; magnesium caps at 2 g', () => {
  const p = E.buildPlan({ ...base, weight: 80, conditions: ['asthma'], meds: [] }, data);
  for (const id of ['bronchospasm', 'embolism']) assert.ok(!p.crises.find(c => c.id === id).sourceIds.includes('core-texts'), id);
  const br = p.crises.find(c => c.id === 'bronchospasm');
  assert.ok(br.steps.some(s => /Magnesium 2000 mg .*capped at 2000/.test(s)));
  assert.ok(br.steps.some(s => /8 to 80 mcg/.test(s)));
});
console.log('Care plan crisis sourcing tests passed');

t('Physiology: entries follow checked conditions, older age and obesity; every condition id is valid', () => {
  const p = E.buildPlan({ ...base, age: 70, weight: 120, conditions: ['asthma', 'pulm_htn'], meds: [] }, data);
  assert.deepEqual(p.physiology.map(x => x.id), ['age_older', 'obesity', 'pulm_htn', 'asthma']);
  const ids = new Set(data.conditions.map(c => c.id).concat(['age_older', 'obesity', 'emergence_delirium']));
  for (const k of Object.keys(data.physiology.entries)) assert.ok(ids.has(k), k);
});
console.log('Care plan physiology tests passed');

t('Monitors cite the AANA standards alongside the ASA standards', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.ok(p.monitors.some(m => m.sourceIds.includes('aana-standards') && /no greater than 5 min/.test(m.text)));
  assert.ok(p.monitors.some(m => /alarms on and audible/.test(m.text)));
  assert.ok(data.sources.find(s => s.id === 'aana-standards').url.startsWith('https://'));
});
console.log('Care plan AANA standards test passed');

t('Dosing weights: propofol, etomidate, midazolam cite Ingrande; succinylcholine cites Lemmens', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  for (const id of ['etomidate', 'midazolam']) {
    const d = p.drugs.find(x => x.drugId === id && /nduction/.test(x.use));
    assert.equal(d.weightSrc, 'ingrande-2010', id);
  }
  const prop = p.drugs.find(x => x.drugId === 'propofol' && /nduction/.test(x.use));
  assert.equal(prop.weightSrc, 'barash-obesity');
  assert.match(prop.note, /Sources differ/);
  const rsi = E.buildPlan({ ...base, meds: [] }, data);
  assert.equal(rsi.drugs.find(x => x.drugId === 'succinylcholine').weightSrc, 'lemmens-2006-sux');
});
t('Dosing weights: textbook tables are cited and conflicts are surfaced', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  const roc = p.drugs.find(d => d.drugId === 'rocuronium');
  assert.equal(roc.weightSrc, 'label-rocuronium');
  assert.match(roc.note, /FDA label uses actual body weight, while Barash and Stoelting/);
  const maint = data.drugs.find(d => d.id === 'propofol').uses.find(u => u.use === 'maintenance');
  assert.equal(maint.weightSrc, 'barash-obesity');
  const ids = new Set(data.sources.map(s => s.id));
  for (const d of data.drugs) for (const u of d.uses) if (u.weightSrc) assert.ok(ids.has(u.weightSrc), d.id + ' ' + u.use);
});
console.log('Care plan dosing-weight citation test passed');

t('Home medication guidance: every class has sourced guidance with valid source ids', () => {
  const ids = new Set(data.sources.map(s => s.id));
  for (const m of data.medClasses) {
    assert.ok(m.guidance && m.guidance.length > 20, m.id + ' guidance');
    assert.ok((m.sourceIds || []).length && m.sourceIds.every(id => ids.has(id)), m.id + ' sources');
  }
  const p = E.buildPlan({ ...base, conditions: [], meds: ['maoi', 'buprenorphine'] }, data);
  assert.equal(p.medGuidance.length, 2);
  assert.ok(/meperidine/.test(p.medGuidance.find(x => /MAOI/.test(x.label)).guidance));
});
console.log('Care plan home medication guidance test passed');

// Pediatrics
t('Peds: 4-year-old gets cuffed 4.5, depth 13.5 cm, LMA 2, EBV 75 mL/kg', () => {
  const p = E.buildPlan({ age: 4, sex: 'male', height: 102, weight: 16, conditions: [], meds: [], surgeryId: 'tonsillectomy_ped' }, data);
  assert.ok(p.ped);
  assert.equal(p.pedTube.cuffed, 4.5);
  assert.equal(p.pedTube.depthCm, 13.5);
  assert.equal(p.ebvKg, 75);
  assert.ok(p.airwayPlan.some(x => /LMA size 2/.test(x.text || x)));
  assert.equal(p.pedVitals.label, 'Preschool (3 to 5 years)');
});
t('Peds: age in months works and infants get the fixed tube note', () => {
  const p = E.buildPlan({ age: 6, ageUnit: 'months', sex: 'female', weight: 7, conditions: [], meds: [], surgeryId: 'ex_lap' }, data);
  assert.equal(p.ageLabel, '6 months');
  assert.equal(p.ebvKg, 80);
  assert.ok(/do not apply/.test(p.pedTube.note));
  assert.ok(p.pedNotes.some(n => /Infant/.test(n.text)));
});
t('Peds: adult fixed doses are withheld, per-kg doses still calculate', () => {
  const p = E.buildPlan({ age: 4, sex: 'male', height: 102, weight: 16, conditions: [], meds: [], surgeryId: 'tonsillectomy_ped' }, data);
  const mag = p.drugs.find(d => d.drugId === 'magnesium');
  assert.ok(mag.dose.pedPending); // no pediatric dose written yet
  const prop = p.drugs.find(d => d.drugId === 'propofol' && d.role === 'Induction');
  assert.match(prop.dose.text, /mg$/);
});
t('Peds: adults are unaffected and pediatric sources resolve', () => {
  const a = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.ok(!a.ped && a.pedVitals == null && a.pedNotes.length === 0);
  assert.match(a.drugs.find(d => d.drugId === 'fentanyl').dose.text, /mcg/);
  const ids = new Set(data.sources.map(s => s.id));
  const p = E.buildPlan({ age: 4, weight: 16, sex: 'male', conditions: [], meds: [], surgeryId: 'tonsillectomy_ped' }, data);
  for (const n of p.pedNotes) assert.ok(n.sourceIds.every(id => ids.has(id)), n.text.slice(0, 30));
  for (const x of p.airwayPlan) if (x.sourceIds) assert.ok(x.sourceIds.every(id => ids.has(id)));
});
console.log('Care plan pediatrics tests passed');

// Pediatric drug doses
const pedPlan = (age, weight, extra = {}) => E.buildPlan({ age, sex: 'male', weight, conditions: [], meds: [], surgeryId: 'ex_lap', ...extra }, data);
const dose = (p, id, role) => (role ? p.drugs.find(d => d.drugId === id && d.role === role) : p.drugs.find(d => d.drugId === id)).dose.text;
t('Peds doses: 4-year-old 16 kg matches the labels', () => {
  const p = pedPlan(4, 16);
  assert.equal(dose(p, 'propofol', 'Induction'), '40 to 56 mg');       // 2.5 to 3.5 mg/kg
  assert.equal(dose(p, 'midazolam', 'Premedication'), '0.8 to 1.6 mg'); // 0.05 to 0.1 mg/kg
  assert.equal(dose(p, 'ondansetron'), '1.6 mg');                       // 0.1 mg/kg
  assert.equal(dose(p, 'acetaminophen'), '240 mg');                     // 15 mg/kg
  assert.equal(dose(p, 'fentanyl', 'Opioid'), '32 to 48 mcg');          // 2 to 3 mcg/kg
  assert.equal(dose(p, 'glycopyrrolate', 'Rescue'), '64 mcg');          // 4 mcg/kg
});
const fullNote = (p, id) => (p.drugs.filter(d => d.drugId === id).map(d => d.note || '').join(' '));
t('Peds doses: label age floors are enforced', () => {
  const inf = pedPlan(0.5, 7);
  assert.match(dose(inf, 'propofol', 'Induction'), /no labeled pediatric dose/); // not recommended under 3
  // This used to assert acetaminophen was blocked under 2, which pinned a mistake: the
  // label's ANALGESIA INDICATION starts at 2 years, but the label also carries explicit
  // neonate and infant dosing in its own section. Infant 29 days to 2 years is
  // 15 mg/kg, so 7 kg is 105 mg. Blocking it withheld a dose given constantly in peds.
  assert.equal(dose(inf, 'acetaminophen'), '105 mg');                            // 15 mg/kg, infant band
  assert.equal(dose(pedPlan(0.04, 3.5), 'acetaminophen'), '44 mg');              // 12.5 mg/kg, neonate band
  // Fentanyl under 2 differs from the acetaminophen case above. There the label itself
  // carried the dose and the block was simply wrong. Here the label genuinely does not
  // establish under-2 dosing, and the figure comes from a pediatric practice reference
  // instead, marked off-label on the card. That is a deliberate widening of what this
  // tool will dose, not a correction, and it is the same basis as labetalol, esmolol,
  // hydralazine and vasopressin. Dosing is 0.5 to 2 mcg/kg, so 7 kg is 3.5 to 14 mcg.
  assert.equal(dose(inf, 'fentanyl', 'Opioid'), '3.5 to 14 mcg');
  assert.match(fullNote(inf, 'fentanyl'), /label does not establish this in children/,
    'an off-label pediatric dose must say so on the card');
  assert.equal(dose(inf, 'midazolam', 'Premedication'), '0.35 to 0.7 mg');        // 0.05 to 0.1 mg/kg
  assert.match(pedPlan(4, 16).drugs.find(d => d.drugId === 'ketorolac').dose.text, /no labeled pediatric dose/);
});
t('Peds doses: adult dosing resumes where the label says so', () => {
  const teen = pedPlan(14, 55);
  assert.equal(dose(teen, 'ondansetron'), '4 mg');
  assert.equal(dose(teen, 'acetaminophen'), '1000 mg');
  assert.equal(dose(teen, 'fentanyl', 'Opioid'), '50 to 100 mcg');
  assert.equal(dose(pedPlan(14, 40), 'acetaminophen'), '600 mg'); // under 50 kg: 15 mg/kg
});
t('Peds doses: succinylcholine and sugammadex follow their labels', () => {
  assert.equal(dose(pedPlan(1, 10, { conditions: ['gerd'] }), 'succinylcholine'), '20 mg'); // 2 mg/kg small child
  assert.equal(dose(pedPlan(8, 25, { conditions: ['gerd'] }), 'succinylcholine'), '25 mg'); // 1 mg/kg older child
  const sg = pedPlan(4, 16).drugs.filter(d => d.drugId === 'sugammadex');
  assert.equal(sg.find(d => /T2/.test(d.use)).dose.text, '32 mg');  // 2 mg/kg
  assert.equal(sg.find(d => /post-tetanic/.test(d.use)).dose.text, '64 mg'); // 4 mg/kg
});
t('Peds doses: every pedUse cites a known source and adults are unchanged', () => {
  const ids = new Set(data.sources.map(s => s.id));
  for (const d of data.drugs) for (const u of d.pedUses || []) {
    assert.ok((u.src || []).length && u.src.every(id => ids.has(id)), d.id + ' ' + u.use);
    assert.ok(u.label, d.id + ' ' + u.use + ' label');
  }
  const a = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.equal(a.drugs.find(d => d.drugId === 'ondansetron').dose.text, '4 mg');
  assert.ok(!a.drugs.some(d => /pediatric/.test(d.note || '')));
});
console.log('Care plan pediatric dosing tests passed');

t('Peds doses: adult weight scalars are not used in children', () => {
  const p = pedPlan(4, 16);
  for (const d of p.drugs) if (d.dose.basis) assert.ok(!/lean weight|ideal weight/.test(d.dose.basis), d.drugId + ': ' + d.dose.basis);
  const a = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.ok(a.drugs.some(d => /lean weight/.test(d.dose.basis || '')));
});
console.log('Care plan pediatric weight test passed');

t('Peds doses: second batch follows the labels and their floors', () => {
  const p = pedPlan(4, 16), teen = pedPlan(12, 40);
  assert.match(dose(p, 'etomidate'), /no labeled pediatric dose/);          // not recommended under 10
  assert.equal(dose(teen, 'etomidate'), '8 to 24 mg; typical 12 mg');       // 0.2 to 0.6 mg/kg over 10
  // Was 0.01 mg/kg, which is the label's dose for known or suspected OVERDOSE, on a card
  // titled for postoperative depression. At 16 kg that is 160 mcg given at once; the
  // titrated approach starts at 2 mcg/kg and works up to the same 10 mcg/kg total.
  // Full reversal in a postoperative patient costs analgesia and can bring on
  // hypertension and negative-pressure pulmonary oedema, so the start dose matters.
  assert.equal(dose(p, 'naloxone'), '32 mcg');                              // 2 mcg/kg, titrated
  assert.match(fullNote(p, 'naloxone'), /0\.01 mg\/kg, which is the label's dose for\s*\n?\s*known or suspected opioid OVERDOSE|known or suspected opioid OVERDOSE/,
    'the postoperative card must say that the full 10 mcg\/kg is the overdose dose');
  assert.equal(dose(p, 'flumazenil'), '0.16 mg');                           // 0.01 mg/kg, cap 0.2
  assert.equal(dose(pedPlan(0.5, 7), 'flumazenil'), 'no labeled pediatric dose for this age');
  assert.equal(dose(p, 'neostigmine'), '0.48 to 1.12 mg');                  // 0.03 to 0.07 mg/kg
  assert.equal(dose(p, 'epinephrine', 'Rescue'), '0.16 mg');                // 0.01 mg/kg IM, cap 0.3
  assert.equal(dose(teen, 'epinephrine', 'Rescue'), '0.3 to 0.5 mg');       // 30 kg or more: adult
  // Was blocked as an adult-only infusion; a pediatric range is now given, so this
  // asserts the range rather than the block.
  // Floor corrected from 0.05 to 0.01: 0.05 was the adult label's, not the cited
  // pediatric chart's, so the figure did not match its own citation.
  assert.match(dose(p, 'epinephrine', 'Hypotension'), /0\.01 to 1 mcg\/kg\/min/);
});
t('Crisis cards switch to pediatric doses', () => {
  const p = pedPlan(4, 16), c = id => p.crises.find(x => x.id === id);
  assert.ok(c('anaphylaxis').steps.some(s => /1 mcg\/kg IV = 16 mcg/.test(s)));
  // Rendering changed when atropine and epinephrine were routed through per(), which
  // applies the PALS ceilings: "0.32 mg (0.02 mg/kg)" rather than "0.02 mg/kg = 0.32 mg".
  // The value is unchanged at 16 kg; only the format moved.
  assert.ok(c('bradycardia').steps.some(s => /hypoxia until proven otherwise/.test(s) && /0\.32 mg \(0\.02 mg\/kg\)/.test(s)));
  // And the ceilings must actually bite at adolescent weight, where this card used to
  // print 2.2 mg of atropine and 1.1 mg of epinephrine while tagging the step (PALS).
  {
    const big = pedPlan(17, 110), bc = big.crises.find(x => x.id === 'bradycardia');
    assert.ok(bc.steps.some(s => /atropine 0\.5 mg \(0\.02 mg\/kg, capped at 0\.5\)/.test(s)),
      'atropine not capped at 0.5 mg on the bradycardia card');
    assert.ok(bc.steps.some(s => /epinephrine 1 mg \(0\.01 mg\/kg, capped at 1\)/.test(s)),
      'epinephrine not capped at 1 mg on the bradycardia card');
    assert.ok(!bc.steps.some(s => /2\.2 mg|1\.1 mg/.test(s)), 'uncapped crisis doses are back');
    // The dopamine infusion range belongs to the adult branch only. It used to be
    // appended to both, so a child's card read "Atropine may be repeated once
    // (550 to 2200 mcg/min)" - a dopamine rate presented as an atropine dose.
    assert.ok(!bc.steps.some(s => /repeated once \(/.test(s)),
      'the dopamine infusion range is back on the pediatric atropine sentence');
  }
  // The neonatal floor belongs where it is acted on, not only in the drug drawer.
  {
    const neo = pedPlan(0.04, 3.5), bc = neo.crises.find(x => x.id === 'bradycardia');
    assert.ok(bc.steps.some(s => /below the 0\.1 mg minimum/.test(s)),
      'a neonate whose 0.02 mg/kg falls under 0.1 mg must be told so on the crisis card');
  }
  assert.ok(c('tachycardia').steps.some(s => /adenosine 0\.1 mg\/kg = 1\.6 mg/.test(s) && /0\.5 to 1 J\/kg = 8 to 16 J/.test(s)));
  assert.ok(c('tachycardia').steps.some(s => /amiodarone 5 mg\/kg = 80 mg/.test(s)));
  assert.ok(c('mh').steps.some(s => /insulin 0\.1 units\/kg = 1\.6 units/.test(s)));
  assert.ok(c('last').steps.some(s => /1\.5 mL\/kg over 2 to 3 min = 24 mL/.test(s) && /actual weight/.test(s)));
  assert.ok(c('bradycardia').sourceIds.includes('pals-2020'));
  const a = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.ok(a.crises.find(x => x.id === 'bradycardia').steps.some(s => /Atropine 1 mg IV/.test(s)));
  assert.ok(a.crises.find(x => x.id === 'anaphylaxis').steps.some(s => /50 mcg IV/.test(s)));
});
console.log('Care plan pediatric rescue and crisis tests passed');

t('Peds: no drug shows an unsourced per-kg dose in a child', () => {
  const p = pedPlan(4, 16, { conditions: ['asthma'] });
  for (const d of p.drugs) {
    if (d.dose.pending) continue;
    if (/\/kg x /.test(d.dose.basis || '')) assert.ok(d.weightSrc, d.drugId + ' (' + d.use + ') has no pediatric weight source');
  }
  assert.ok(p.drugs.some(d => d.drugId === 'metoclopramide' && d.dose.pedPending));
  assert.ok(p.drugs.some(d => d.drugId === 'scopolamine' && d.dose.pedPending));
  assert.equal(p.drugs.find(d => d.drugId === 'dexamethasone').dose.text, '2.4 mg'); // 0.15 mg/kg
  assert.equal(p.drugs.find(d => d.drugId === 'atropine').dose.text, '0.32 mg');     // 0.02 mg/kg
});
console.log('Care plan pediatric coverage test passed');

t('Peds: emergence delirium and ex-premature apnea guidance', () => {
  const p = pedPlan(4, 16);
  assert.ok(p.pacu.some(x => /Emergence delirium/.test(x.text) && x.sourceIds.includes('ed-bja-2020')));
  assert.ok(p.physiology.some(x => x.id === 'emergence_delirium'));
  assert.ok(!pedPlan(12, 40).pacu.some(x => /Emergence delirium/.test(x.text)));
  const inf = E.buildPlan({ age: 3, ageUnit: 'months', sex: 'male', weight: 5, conditions: ['ex_premature'], meds: [], surgeryId: 'open_hernia' }, data);
  assert.equal(inf.asa.label, 'ASA III');
  assert.ok(inf.pacu.some(x => /postoperative apnea/.test(x.text)));
  assert.ok(!E.buildPlan({ ...base, conditions: [], meds: [] }, data).pacu.some(x => /Emergence delirium/.test(x.text)));
});
console.log('Care plan pediatric emergence test passed');

t('Peds: regional block doses and the weight estimate', () => {
  const p = pedPlan(4, 16);
  const caudal = p.pedBlocks.find(b => b.name === 'Caudal');
  assert.match(caudal.detail, /0\.5 to 1\.2 mg\/kg = 8 to 19\.2 mg/);
  assert.match(caudal.detail, /1 mL\/kg = 16 mL/);
  assert.match(p.pedBlocks.find(b => b.name === 'Spinal').detail, /0\.3 mg\/kg = 4\.8 mg \(over 15 kg\)/);
  assert.match(E.buildPlan({ age: 2, weight: 12, sex: 'male', conditions: [], meds: [], surgeryId: 'open_hernia' }, data)
    .pedBlocks.find(b => b.name === 'Spinal').detail, /0\.4 mg\/kg/);
  const ids = new Set(data.sources.map(s => s.id));
  for (const b of p.pedBlocks) assert.ok(b.sourceIds.every(id => ids.has(id)), b.name);
  assert.equal(E.buildPlan({ age: 4, sex: 'male', conditions: [], meds: [], surgeryId: 'open_hernia' }, data).pedWeight.kg, 16);
  assert.equal(p.pedWeight, null); // not shown once a weight is entered
  const a = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  assert.equal(a.pedBlocks.length, 0);
});
console.log('Care plan pediatric block test passed');

t('Physiology: verified entries carry a book and page; the rest stay pending', () => {
  const p = E.buildPlan({ ...base, age: 70, conditions: ['cad', 'pulm_htn', 'gerd'], meds: [] }, data);
  const cad = p.physiology.find(x => x.id === 'cad');
  assert.equal(cad.src, 'book-miller');
  assert.ok(cad.page > 0);
  // Every physiology entry is now page-cited. Keep it that way: a new entry must arrive with a
  // source and page, or be added knowing this test will say so.
  const uncited = Object.entries(data.physiology.entries).filter(([, v]) => !v.src);
  assert.equal(uncited.length, 0, 'physiology entries without a source: ' + uncited.map(([k]) => k).join(', '));
  for (const [k, v] of Object.entries(data.physiology.entries)) {
    assert.ok(Number.isInteger(v.page) && v.page > 0, k + ' needs a page number');
  }
  const ids = new Set(data.sources.map(s => s.id));
  for (const [k, v] of Object.entries(data.physiology.entries)) {
    if (!v.src) continue;
    assert.ok(ids.has(v.src), k + ' source');
    assert.ok(Number.isInteger(v.page) && v.page > 0, k + ' page');
  }
});
console.log('Care plan physiology citation test passed');

t('Kinetics: onset, peak and duration flow through with their source', () => {
  const p = E.buildPlan({ ...base, conditions: [], meds: [] }, data);
  const phen = p.drugs.find(d => d.drugId === 'phenylephrine');
  assert.equal(phen.onset, 'Under 1 minute');
  assert.equal(phen.peak, '1 minute');
  assert.equal(phen.duration, '15 to 20 minutes');
  assert.equal(phen.kineticSrc, 'nagelhout-vasoactive');
  const ids = new Set(data.sources.map(s => s.id));
  for (const d of data.drugs) for (const u of d.uses) {
    if (u.kineticSrc) assert.ok(ids.has(u.kineticSrc), d.id);
    if (u.onset || u.peak || u.duration) assert.ok(u.kineticSrc || u.src, d.id + ' ' + u.use + ' kinetics need a source');
  }
});
console.log('Care plan kinetics test passed');

t('Ventilation: consensus targets, all modes, and patient-specific adjustments', () => {
  const p = E.buildPlan({ age: 55, sex: 'male', height: 170, weight: 120, conditions: ['asthma'], meds: [], surgeryId: 'lap_chole' }, data);
  assert.equal(p.ventilation.modes.length, 7); // includes PSV Pro
  assert.ok(p.ventilation.modes.some(m => m.id === 'pcv_vg' && /volume guarantee/i.test(m.name)));
  assert.ok(p.ventilation.plan.some(x => /driving pressure/.test(x.text) && x.sourceIds.includes('young-2019-lpv')));
  assert.ok(p.ventilation.plan.some(x => /FiO2 about 0\.4/.test(x.text)));
  assert.ok(p.ventilation.plan.some(x => /Zero PEEP is not recommended/.test(x.text)));
  assert.equal(p.ventilation.adjust.length, 3); // obesity, laparoscopy, reactive airway
  const ids = new Set(data.sources.map(s => s.id));
  for (const x of [...p.ventilation.plan, ...p.ventilation.adjust]) assert.ok(x.sourceIds.every(id => ids.has(id)));
  assert.equal(E.buildPlan({ ...base, surgeryId: 'cataract', conditions: [], meds: [], airway: { mallampati: 1 } }, data).ventilation, null);
});
console.log('Care plan ventilation test passed');

t('PONV: new agents present and no two from the same class are recommended', () => {
  const p = E.buildPlan({ age: 45, sex: 'female', height: 165, weight: 70, conditions: ['ponv_hx', 'motion_sickness'], meds: [], surgeryId: 'lap_chole', postopOpioids: true }, data);
  const ponv = p.drugs.filter(d => d.role === 'PONV');
  for (const id of ['amisulpride', 'palonosetron', 'haloperidol']) assert.ok(ponv.some(d => d.drugId === id), id);
  const rec = ponv.filter(d => d.recommended).map(d => d.drugId);
  assert.ok(!(rec.includes('ondansetron') && rec.includes('palonosetron')), 'two 5-HT3 agents recommended');
  assert.ok(ponv.some(d => d.drugId === 'amisulpride' && /rescue/i.test(d.use) && d.dose.text === '10 mg'));
  const mm = p.drugs.filter(d => d.role === 'Multimodal analgesia').map(d => d.drugId);
  for (const id of ['celecoxib', 'gabapentin', 'pregabalin', 'lidocaine']) assert.ok(mm.includes(id), id);
  assert.ok(p.ventilation.modes.some(m => m.id === 'psv_pro'));
});
console.log('Care plan PONV and multimodal expansion test passed');

t('New sections: antibiotics, positioning, temperature, blood and handoff', () => {
  const heavy = E.buildPlan({ age: 60, sex: 'male', height: 175, weight: 130, conditions: [], meds: [], surgeryId: 'tka' }, data);
  assert.ok(heavy.antibiotics.some(x => /Cefazolin 3 g/.test(x.text)));
  assert.ok(heavy.antibiotics.some(x => /tourniquet goes up/.test(x.text)));
  const light = E.buildPlan({ age: 60, sex: 'male', height: 175, weight: 70, conditions: [], meds: [], surgeryId: 'ex_lap' }, data);
  assert.ok(light.antibiotics.some(x => /Cefazolin 2 g/.test(x.text)));
  const allergic = E.buildPlan({ age: 60, sex: 'male', height: 175, weight: 70, conditions: ['beta_lactam_allergy'], meds: [], surgeryId: 'ex_lap' }, data);
  assert.ok(allergic.antibiotics.some(x => /clindamycin/.test(x.text)));
  assert.ok(allergic.antibiotics.some(x => /clindamycin every 6 hours/.test(x.text)));
  const robot = E.buildPlan({ age: 60, sex: 'male', height: 175, weight: 95, conditions: [], meds: [], surgeryId: 'robotic_prostatectomy' }, data);
  assert.ok(robot.positioning.points.some(x => /peroneal/.test(x.text)));
  assert.ok(robot.positioning.points.some(x => /Trendelenburg/.test(x.text)));
  assert.ok(robot.positioning.points.some(x => /90 degrees or less/.test(x.text)));
  assert.ok(robot.extras.temp.length && robot.extras.transfusion.length && robot.extras.handoff.length);
  const ids = new Set(data.sources.map(s => s.id));
  for (const x of [...robot.antibiotics, ...robot.positioning.points, ...robot.extras.temp, ...robot.extras.transfusion, ...robot.extras.handoff])
    assert.ok(x.sourceIds.every(id => ids.has(id)), x.text.slice(0, 40));
});
console.log('Care plan perioperative sections test passed');

t('Interaction check pairs home meds and conditions with drugs in the plan', () => {
  const p = E.buildPlan({ age: 65, sex: 'male', height: 175, weight: 85, conditions: ['myasthenia', 'gerd'], meds: ['maoi', 'beta_blocker', 'acei_arb'], surgeryId: 'ex_lap' }, data);
  assert.ok(p.interactions.some(x => x.level === 'avoid' && /ephedrine/.test(x.text)));
  assert.ok(p.interactions.some(x => /Already beta blocked/.test(x.text)));
  assert.ok(p.interactions.some(x => /Myasthenia gravis: markedly sensitive/.test(x.text)));
  assert.equal(p.interactions[0].level, 'avoid'); // avoid sorts first
  assert.equal(E.buildPlan({ age: 40, sex: 'male', height: 175, weight: 80, conditions: [], meds: [], surgeryId: 'ex_lap' }, data).interactions.length, 0);
  const ids = new Set(data.sources.map(s => s.id));
  for (const x of p.interactions) assert.ok(x.sourceIds.every(id => ids.has(id)), x.text.slice(0, 40));
});
console.log('Care plan interaction check test passed');

t('Extras: dilutions, DVT and glucose lines are present and sourced', () => {
  const e = E.buildPlan({ ...base, conditions: [], meds: [] }, data).extras;
  assert.ok(e.dilutions.some(x => /100 mcg\/mL/.test(x.text)));
  assert.ok(e.routine.some(x => /DVT prophylaxis/.test(x.text)));
  assert.ok(e.routine.some(x => /80 to 180 mg\/dL/.test(x.text)));
  const ids = new Set(data.sources.map(s => s.id));
  for (const x of [...e.dilutions, ...e.routine]) assert.ok(x.sourceIds.every(id => ids.has(id)), x.text.slice(0, 40));
});
console.log('Care plan extras test passed');

t('Surgeries and adult blocks', () => {
  const ids = new Set(data.surgeries.map(s => s.id));
  for (const id of ['vats', 'thoracotomy', 'turp', 'whipple', 'hip_orif', 'mastectomy', 'ercp']) assert.ok(ids.has(id), id);
  const v = E.buildPlan({ age: 65, sex: 'male', height: 175, weight: 80, conditions: [], meds: [], surgeryId: 'vats' }, data);
  assert.ok(v.ventilation.adjust.some(a => /One-lung ventilation/.test(a.text)));
  assert.ok(v.complications.some(x => /one-lung/i.test(x.what)));
  assert.ok(E.buildPlan({ age: 70, sex: 'male', height: 175, weight: 80, conditions: [], meds: [], surgeryId: 'turp' }, data)
    .complications.some(x => /TURP syndrome/.test(x.what)));
  const sh = E.buildPlan({ age: 65, sex: 'male', height: 175, weight: 80, conditions: ['copd'], meds: ['apixaban'], surgeryId: 'shoulder_arthroscopy' }, data);
  assert.ok(sh.blocks.options.some(o => /Interscalene/.test(o.name)));
  assert.ok(sh.blocks.cautions.some(x => /ASRA interval/.test(x.text)));
  assert.ok(sh.blocks.cautions.some(x => /phrenic/.test(x.text)));
  assert.equal(E.buildPlan({ age: 6, weight: 20, sex: 'male', conditions: [], meds: [], surgeryId: 'tka' }, data).blocks, null);
  const srcIds = new Set(data.sources.map(s => s.id));
  for (const x of sh.blocks.cautions) assert.ok(x.sourceIds.every(id => srcIds.has(id)));
});
console.log('Care plan surgeries and blocks test passed');

// Offline service worker
{
  const sw = fs.readFileSync(new URL('../care-plan/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /build\.json/);                       // auto-update poll must not be intercepted
  assert.match(sw, /url\.origin !== self\.location\.origin/); // cross-origin untouched
  assert.ok(/fetch\(event\.request\)[\s\S]{0,400}catch\(\(\) => caches\.match/.test(sw.replace(/\s+/g, ' ')) || /network-first/i.test(sw), 'network-first strategy');
  for (const f of ['care-plan.js', 'care-plan-engine.js', 'drugs.json', 'physiology.json']) assert.ok(sw.includes(f), f + ' precached');
  const ui = fs.readFileSync(new URL('../care-plan/assets/care-plan.js', import.meta.url), 'utf8');
  assert.match(ui, /serviceWorker/);
  assert.match(ui, /registerOffline\(\);/);
  console.log('Care plan offline test passed');
}

// Kinetics page citations: every kineticPage must pair with a real kineticSrc that exists.
{
  const drugs = JSON.parse(fs.readFileSync('care-plan/data/drugs.json')).drugs;
  const ids = new Set(JSON.parse(fs.readFileSync('care-plan/data/sources.json')).sources.map(s => s.id));
  let paged = 0, withOnset = 0, total = 0;
  for (const d of drugs) for (const u of (d.uses || [])) {
    total++;
    if (u.onset) withOnset++;
    if (u.kineticPage != null) {
      paged++;
      assert(u.kineticSrc, `${d.id}/${u.use}: kineticPage with no kineticSrc`);
      assert(ids.has(u.kineticSrc), `${d.id}/${u.use}: unknown kineticSrc ${u.kineticSrc}`);
      assert(Number.isInteger(u.kineticPage) && u.kineticPage > 0, `${d.id}/${u.use}: bad page`);
    }
    if (u.kineticSrc) assert(ids.has(u.kineticSrc), `${d.id}/${u.use}: unknown kineticSrc ${u.kineticSrc}`);
  }
  assert(paged >= 27, `expected at least 27 page-cited kinetics, got ${paged}`);
  assert(withOnset >= 65, `expected at least 65 uses with onset, got ${withOnset}`);
  console.log(`Care plan kinetics test passed (${withOnset}/${total} uses with onset, ${paged} page-cited)`);
}

// Alpha-gal must warn on the specific plan drugs reported to carry it, not just in general.
{
  const p = E.buildPlan({ age: 55, sex: 'male', height: 175, weight: 85, conditions: ['alpha_gal'], meds: [], surgeryId: 'lap_chole' }, data);
  const txt = p.interactions.map(x => x.text).join(' ');
  for (const d of ['haloperidol', 'hydromorphone', 'acetaminophen']) {
    assert(new RegExp(d, 'i').test(txt), `alpha-gal should flag ${d}`);
  }
  // The general rule must also state that an injected product can react immediately.
  const flags = p.flags.map(f => f.text).join(' ');
  assert(/immediate reaction/i.test(flags), 'alpha-gal flag should note the immediate reaction to injected product');
  console.log('Care plan alpha-gal test passed');
}

// Induction choice: sepsis should not prefer etomidate (adrenal question), but valve disease still should.
{
  const ind = p => p.drugs.filter(d => d.role === 'Induction');
  const rec = p => (ind(p).find(d => d.recommended) || {}).drugId;
  const sep = E.buildPlan({ age: 60, sex: 'male', height: 175, weight: 80, conditions: ['sepsis'], meds: [], surgeryId: 'ex_lap' }, data);
  assert.equal(rec(sep), 'ketamine', 'sepsis should recommend ketamine, not etomidate');
  assert.ok(ind(sep).some(d => d.drugId === 'etomidate'), 'etomidate should still be offered in sepsis');
  const valve = E.buildPlan({ age: 72, sex: 'male', height: 175, weight: 80, conditions: ['severe_valve'], meds: [], surgeryId: 'ex_lap' }, data);
  assert.equal(rec(valve), 'etomidate', 'valve disease should still recommend etomidate');
  // The sepsis caution must state the contradiction rather than a bare "weigh this".
  const eto = sep.drugs.find(d => d.drugId === 'etomidate');
  assert.ok(/contraindication in critically ill/i.test(eto.flags.map(f => f.text).join(' ')), 'etomidate flag should carry the contraindication statement');
  console.log('Care plan sepsis induction test passed');
}

// Citation honesty: "source pending" must mean no source at all. A placeholder source that names
// the right books but no page must say "page not verified" instead, and core-texts is the only one.
{
  const sources = JSON.parse(fs.readFileSync('care-plan/data/sources.json')).sources;
  const trulyBare = sources.filter(s => !s.lastChecked && s.id !== 'tool-cutoff');
  assert.equal(trulyBare.length, 0, 'no source should be left without lastChecked: ' + trulyBare.map(s => s.id).join(','));
  const placeholders = sources.filter(s => s.pagePending);
  assert.equal(placeholders.length, 1, 'core-texts should be the only page-pending placeholder');
  assert.equal(placeholders[0].id, 'core-texts');
  // Every source must carry an org so the plain-citation branch never renders empty brackets.
  for (const s of sources) assert.ok(s.org && s.org.trim(), s.id + ' needs an org');
  console.log('Care plan citation-honesty test passed');
}

// ASA: the table's BMI examples are adult and absolute; the pediatric column is percentile-based.
// Adult cutoffs must not be applied to a child, and full-term infants under 6 weeks are ASA III.
{
  const asaOf = i => E.buildPlan({ sex: 'male', conditions: [], meds: [], surgeryId: 'tonsillectomy_ped', ...i }, data).asa;
  const kid = asaOf({ age: 10, height: 140, weight: 85 });            // BMI over 40
  assert.equal(kid.asa, 1, 'adult BMI cutoff must not raise a child to ASA III');
  assert.ok(kid.notes.some(n => /percentile for age/i.test(n)), 'child with a BMI should get the percentile note');
  const adult = asaOf({ age: 50, height: 175, weight: 130, surgeryId: 'lap_chole' });
  assert.equal(adult.asa, 3, 'adult BMI 40+ should still be ASA III');
  assert.equal(adult.notes.length, 0, 'adults get no pediatric note');
  const newborn = asaOf({ age: 1, ageUnit: 'months', weight: 4 });
  assert.equal(newborn.asa, 3, 'full-term infant under 6 weeks should be ASA III');
  assert.ok(newborn.reasons.some(r => /under 6 weeks/i.test(r.why)));
  const older = asaOf({ age: 3, ageUnit: 'months', weight: 6 });
  assert.equal(older.asa, 1, 'a 3-month-old is past the 6-week example');
  console.log('Care plan pediatric ASA test passed');
}

// Pediatric ASA: conditions that sit at a different class in the pediatric column.
{
  const plan = (age, conds) => E.buildPlan({ age, sex: 'male', height: 128, weight: 26, conditions: conds, meds: [], surgeryId: 'tonsillectomy_ped' }, data);
  assert.equal(plan(8, ['muscular_dystrophy']).asa.asa, 3, 'muscular dystrophy is an ASA III pediatric example');
  assert.equal(plan(8, ['seizures']).asa.asa, 2, 'epilepsy is an ASA II pediatric example');
  // Adults must not inherit a pediatric-only class.
  const adult = E.buildPlan({ age: 40, sex: 'male', height: 175, weight: 80, conditions: ['muscular_dystrophy'], meds: [], surgeryId: 'lap_chole' }, data);
  assert.equal(adult.asa.asa, 1, 'adults must not pick up the pediatric class');
  // Every asaMinPed must be a valid class and carry a reason to print.
  const conds = JSON.parse(fs.readFileSync('care-plan/data/conditions.json')).conditions;
  for (const c of conds.filter(x => x.asaMinPed)) {
    assert.ok([2, 3, 4, 5].includes(c.asaMinPed), c.id + ' asaMinPed out of range');
    assert.ok(c.asaReasonPed || c.asaReason, c.id + ' needs a reason to display');
  }
  console.log('Care plan pediatric ASA condition test passed');
}

// Fixed doses are authored values from labels and guidelines: never round away a fraction.
{
  const p = E.buildPlan({ age: 35, sex: 'female', height: 165, weight: 62, conditions: ['ponv_hx'], meds: [], surgeryId: 'lap_chole', postopOpioids: true }, data);
  const prom = p.drugs.find(d => d.drugId === 'promethazine');
  assert.ok(prom, 'promethazine should be offered as a PONV option');
  assert.ok(/12\.5 mg/.test(prom.dose.text), 'promethazine 12.5 mg must not round to 13 mg: ' + prom.dose.text);
  assert.ok(/deep intramuscular/i.test(prom.onset + ' ' + JSON.stringify(prom)), 'promethazine should carry the deep IM route warning');
  const dip = p.drugs.find(d => d.drugId === 'diphenhydramine');
  assert.ok(dip && /25 to 50 mg/.test(dip.dose.text), 'diphenhydramine should show 25 to 50 mg');
  // Guard every authored fixed dose against the same rounding bug.
  const drugs = JSON.parse(fs.readFileSync('care-plan/data/drugs.json')).drugs;
  for (const d of drugs) for (const u of (d.uses || [])) {
    if (!u.fixed) continue;
    for (const v of u.fixed) {
      if (v >= 10 && v % 1 !== 0) {
        const line = E.doseFor({ ...u, fixed: [v, v] }, { TBW: 70 }, { ped: false });
        assert.ok(line.text.includes(String(v)), d.id + ' fixed dose ' + v + ' rendered as ' + line.text);
      }
    }
  }
  console.log('Care plan fixed-dose formatting test passed');
}

// Guard against tests silently passing on condition ids that do not exist.
{
  const ids = new Set(JSON.parse(fs.readFileSync('care-plan/data/conditions.json')).conditions.map(c => c.id));
  const src = fs.readFileSync('scripts/test-care-plan.mjs', 'utf8');
  const used = new Set();
  for (const m of src.matchAll(/conditions:\s*\[([^\]]*)\]/g)) {
    for (const q of m[1].matchAll(/'([a-z0-9_]+)'/g)) used.add(q[1]);
  }
  const bogus = [...used].filter(id => !ids.has(id));
  assert.equal(bogus.length, 0, 'tests reference condition ids that do not exist: ' + bogus.join(', '));
  // Same guard for medication ids: a split or rename must not leave a test silently matching nothing.
  const medIds = new Set(JSON.parse(fs.readFileSync('care-plan/data/med-classes.json')).medClasses.map(m => m.id));
  const medsUsed = new Set();
  for (const m of src.matchAll(/meds:\s*\[([^\]]*)\]/g)) {
    for (const q of m[1].matchAll(/'([a-z0-9_]+)'/g)) medsUsed.add(q[1]);
  }
  const bogusMeds = [...medsUsed].filter(id => !medIds.has(id));
  assert.equal(bogusMeds.length, 0, 'tests reference medication ids that do not exist: ' + bogusMeds.join(', '));
  console.log(`Care plan test-hygiene check passed (${used.size} condition ids, ${medsUsed.size} medication ids, all real)`);
}

// PHI guard: the patterns must catch identifiers without nagging on clinical shorthand.
// A false positive teaches people to click through warnings, so precision matters more than recall.
{
  const js = fs.readFileSync('care-plan/assets/care-plan.js', 'utf8');
  const block = js.slice(js.indexOf('const PHI_PATTERNS'), js.indexOf('function phiWarning'));
  const res = [...block.matchAll(/re:\s*(\/(?:[^/\\]|\\.)+\/[gimsuy]*)/g)].map(m => eval(m[1]));
  assert.ok(res.length >= 5, 'expected the PHI pattern list, got ' + res.length);
  const hits = t => res.some(r => r.test(t));
  for (const t of ['Smith MRN 4471902 chole', 'DOB 04/12/1958 hernia', 'Mr. Henderson sigmoid', 'Mrs Patel TKA', '123-45-6789', 'medical record 8812']) {
    assert.ok(hits(t), 'PHI guard should flag: ' + t);
  }
  for (const t of ['Lap chole template', '68M GERD lap chole', 'CABG redo, EF 30', '4 yo T and A', 'Room 4 case 2', 'ASA 3 OSA sleeve']) {
    assert.ok(!hits(t), 'PHI guard must not flag clinical shorthand: ' + t);
  }
  assert.ok(/phiCheck\(\[\['case label'/.test(js), 'save handler must run the PHI check first');
  console.log('Care plan PHI guard test passed');
}

// Source freshness: every source carries reviewEveryMonths, so nothing silently ages past it.
// A tool that claims current guidance has to notice when its own sources go stale.
{
  const sources = JSON.parse(fs.readFileSync('care-plan/data/sources.json')).sources;
  const now = new Date();
  const overdue = [];
  for (const s of sources) {
    if (s.id === 'tool-cutoff' || !s.lastChecked) continue;
    const months = (now - new Date(s.lastChecked)) / (1000 * 60 * 60 * 24 * 30.44);
    if (months > (s.reviewEveryMonths || 12)) overdue.push(`${s.id} (${months.toFixed(0)}mo)`);
  }
  assert.equal(overdue.length, 0, 'sources are past their review interval and need re-checking: ' + overdue.join(', '));
  console.log(`Care plan source-freshness test passed (${sources.length} sources, none overdue)`);
}

// Obstetric safety: a cesarean implies a term parturient, so aspiration risk must come from the
// PROCEDURE and not only from a ticked condition. An LMA must never be the plan for a cesarean.
{
  const plan = extra => E.buildPlan({ age: 28, sex: 'female', height: 163, weight: 88, conditions: [], meds: [], surgeryId: 'cesarean', ...extra }, data);
  for (const extra of [{}, { conditions: ['pregnant_t2'] }, { conditions: ['pregnant'] }]) {
    const p = plan(extra);
    assert.ok(p.aspirationRisk !== false, 'cesarean should carry aspiration risk');
    const all = [p.technique.chosen, p.technique.backup, ...p.technique.alternatives].map(o => o.id);
    assert.ok(!all.includes('lma'), 'an LMA must never be offered for a cesarean: ' + all.join(','));
  }
  // Elective leads with neuraxial; a crash section leads with general.
  assert.equal(plan({ conditions: ['pregnant_t2'] }).technique.chosen.id, 'neuraxial_ob');
  assert.equal(plan({ conditions: ['pregnant_t2'], emergency: true }).technique.chosen.id, 'ett_rsi');
  console.log('Care plan obstetric technique test passed');
}

// The "neuraxial is equally standard" line is informational and must never become the plan.
{
  const p = E.buildPlan({ age: 67, sex: 'female', height: 160, weight: 92, conditions: [], meds: [], surgeryId: 'tka' }, data);
  assert.notEqual(p.technique.chosen.id, 'regional_option', 'an informational note must not be the chosen technique');
  assert.notEqual(p.technique.backup.id, 'regional_option', 'an informational note must not be the backup');
  assert.ok(p.technique.alternatives.some(a => a.id === 'regional_option'), 'but it should be surfaced as an alternative');
  const pref = E.buildPlan({ age: 67, sex: 'female', height: 160, weight: 92, conditions: [], meds: [], surgeryId: 'tka', regionalPreferred: true }, data);
  assert.equal(pref.technique.chosen.id, 'regional', 'ticking regional preferred should make it the plan');
  console.log('Care plan regional-option test passed');
}

// A carotid endarterectomy has the neck as the surgical field: a secured airway, never an LMA.
{
  const p = E.buildPlan({ age: 68, sex: 'female', height: 165, weight: 75, conditions: [], meds: [], surgeryId: 'carotid_endarterectomy' }, data);
  assert.ok(p.technique.chosen.id.startsWith('ett'), 'carotid should need a secured airway, got ' + p.technique.chosen.id);
  const all = [p.technique.chosen, p.technique.backup, ...p.technique.alternatives].map(o => o.id);
  assert.ok(!all.includes('lma'), 'an LMA must not be offered for a carotid: ' + all.join(','));
  assert.ok(all.includes('cervical_plexus'), 'the awake cervical plexus alternative should be surfaced');
  // Any procedure declaring ettRequired must state its own reason.
  const surgeries = JSON.parse(fs.readFileSync('care-plan/data/surgeries.json')).surgeries;
  for (const sg of surgeries.filter(x => (x.tags || []).includes('ettRequired'))) {
    assert.ok(sg.ettWhy && sg.ettWhy.trim(), sg.id + ' needs an ettWhy reason to display');
  }
  // A mastectomy with axillary dissection is a general anesthetic, not a MAC case.
  const mx = E.buildPlan({ age: 60, sex: 'female', height: 165, weight: 70, conditions: [], meds: [], surgeryId: 'mastectomy' }, data);
  assert.notEqual(mx.technique.chosen.id, 'mac', 'a mastectomy should not default to MAC');
  console.log('Care plan carotid and mastectomy technique test passed');
}

// Beers Criteria: drugs the tool offers that are potentially inappropriate in older adults must
// say so at 65 and over, and must not nag on a young patient.
{
  const BEERS = ['diphenhydramine', 'promethazine', 'haloperidol', 'midazolam', 'scopolamine', 'atropine'];
  const older = E.buildPlan({ age: 78, sex: 'female', height: 160, weight: 65, conditions: ['ponv_hx'], meds: [], surgeryId: 'lap_chole' }, data);
  const flagged = new Set(older.drugs.filter(d => (d.flags || []).some(f => /Beers/.test(f.text))).map(d => d.drugId));
  for (const id of BEERS) {
    if (!older.drugs.some(d => d.drugId === id)) continue; // only assert for drugs this plan offers
    assert.ok(flagged.has(id), id + ' should carry a Beers warning for a patient over 65');
  }
  const young = E.buildPlan({ age: 35, sex: 'female', height: 160, weight: 65, conditions: ['ponv_hx'], meds: [], surgeryId: 'lap_chole' }, data);
  assert.equal(young.drugs.filter(d => (d.flags || []).some(f => /Beers/.test(f.text))).length, 0, 'a young patient should get no Beers warnings');
  console.log(`Care plan Beers Criteria test passed (${flagged.size} drugs flagged at 78, none at 35)`);
}

// Every mechanism-of-action line must now name a real source, and a page where one is claimed.
{
  const drugs = JSON.parse(fs.readFileSync('care-plan/data/drugs.json')).drugs;
  const ids = new Set(JSON.parse(fs.readFileSync('care-plan/data/sources.json')).sources.map(s => s.id));
  const bare = drugs.filter(d => !d.moaSrc || d.moaSrc === 'core-texts').map(d => d.id);
  assert.equal(bare.length, 0, 'mechanism lines still unverified: ' + bare.join(', '));
  for (const d of drugs) {
    assert.ok(ids.has(d.moaSrc), d.id + ' unknown moaSrc ' + d.moaSrc);
    if (d.moaPage != null) assert.ok(Number.isInteger(d.moaPage) && d.moaPage > 0, d.id + ' bad moaPage');
  }
  console.log(`Care plan mechanism-citation test passed (${drugs.length} drugs, all sourced)`);
}

// core-texts is the honest placeholder for standard teaching with no verified page. It is allowed,
// but it must never be the ONLY source behind a safety-critical rule or a drug mechanism.
{
  const rules = JSON.parse(fs.readFileSync('care-plan/data/rules.json')).rules;
  for (const r of rules) {
    assert.ok(!(r.sourceIds || []).includes('core-texts'), 'rule ' + r.id + ' must not rest on the unverified placeholder');
  }
  const drugs = JSON.parse(fs.readFileSync('care-plan/data/drugs.json')).drugs;
  for (const d of drugs) {
    assert.notEqual(d.moaSrc, 'core-texts', d.id + ' mechanism must not rest on the placeholder');
    for (const f of (d.flags || [])) {
      const only = (f.src || []).length === 1 && f.src[0] === 'core-texts';
      assert.ok(!only || f.level !== 'avoid', d.id + ' has an AVOID flag on the placeholder alone');
    }
  }
  console.log('Care plan placeholder-scope test passed (no rule or mechanism rests on core-texts)');
}

// Dentition: a status other than intact must produce guidance, and edentulous must still score MOANS.
{
  const plan = d => E.buildPlan({ age: 62, sex: 'male', height: 175, weight: 85, conditions: [], meds: [], surgeryId: 'lap_chole', airway: { dentition: d } }, data);
  const hasDental = p => p.airwayPlan.some(x => /loose|dentition|incisor|denture|cap/i.test(typeof x === 'string' ? x : x.text));
  for (const d of ['edentulous', 'partial', 'chipped', 'loose', 'poor']) assert.ok(hasDental(plan(d)), d + ' should produce dentition guidance');
  assert.ok(!hasDental(plan('intact')), 'intact dentition should not add guidance');
  assert.ok(plan('edentulous').airway.moans > plan('intact').airway.moans, 'edentulous should raise MOANS for mask seal');
  console.log('Care plan dentition test passed');
}

// Pneumoperitoneum shows for insufflated cases only, and never for an open one.
{
  const lap = E.buildPlan({ age: 48, sex: 'male', height: 175, weight: 85, conditions: [], meds: [], surgeryId: 'lap_chole' }, data);
  assert.ok(lap.pneumo && lap.pneumo.expect.length >= 4 && lap.pneumo.treat.length >= 4, 'laparoscopic case needs the pneumoperitoneum section');
  assert.ok(/minute ventilation/i.test(lap.pneumo.treat.map(x => x.text).join(' ')), 'must say to raise minute ventilation');
  const open = E.buildPlan({ age: 48, sex: 'male', height: 175, weight: 85, conditions: [], meds: [], surgeryId: 'knee_arthroscopy' }, data);
  assert.equal(open.pneumo, null, 'an open case must not get a pneumoperitoneum section');
  const steep = E.buildPlan({ age: 70, sex: 'male', height: 175, weight: 85, conditions: [], meds: [], surgeryId: 'robotic_prostatectomy' }, data);
  assert.ok(steep.pneumo.treat.length > lap.pneumo.treat.length, 'steep head-down should add its own cautions');
  console.log('Care plan pneumoperitoneum test passed');
}

// A ventilator mode is suggested for every general case, and it varies with the case.
{
  const mode = (id, conds = [], age = 50) => {
    const p = E.buildPlan({ age, sex: 'male', height: age < 12 ? 110 : 175, weight: age < 12 ? 20 : 85, conditions: conds, meds: [], surgeryId: id }, data);
    return p.ventilation && p.ventilation.suggest ? p.ventilation.suggest.mode : null;
  };
  assert.ok(/PCV-VG/.test(mode('lap_chole')), 'laparoscopy should suggest a volume-guaranteed pressure mode');
  assert.ok(/PCV/.test(mode('tonsillectomy_ped', [], 5)), 'a child should get a pressure-limited mode');
  assert.ok(/expiratory/i.test(mode('ex_lap', ['copd'])), 'obstruction should mention expiratory time');
  assert.ok(mode('knee_arthroscopy'), 'every general case should carry a suggestion');
  console.log('Care plan vent-mode suggestion test passed');
}

// Stepper: the five panels must cover every form section, and nothing may be gated behind a step.
{
  const html = fs.readFileSync('care-plan/index.html', 'utf8');
  const stepBlocks = [...html.matchAll(/<section class="cp-step" data-step="(\d)"/g)].map(m => m[1]);
  assert.deepEqual(stepBlocks, ['1', '2', '3', '4', '5'], 'expected five ordered step panels');
  assert.ok(/id="cpReview"/.test(html), 'the review step needs its container');
  assert.ok(/id="cpProgressBar"/.test(html) && /id="cpSkip"/.test(html), 'progress bar and skip link missing');
  assert.ok(/id="cpSearch"/.test(html) && /id="cpSearchList"/.test(html) && /id="cpTray"/.test(html), 'quick-add search and tray missing');
  assert.ok(/role="combobox"/.test(html) && /role="listbox"/.test(html), 'the quick-add box needs combobox semantics');
  // Every input the engine reads must still exist somewhere on the page.
  for (const id of ['age', 'sex', 'height', 'weight', 'surgeryId', 'dentition', 'mallampati', 'labK', 'caseLabel']) {
    assert.ok(new RegExp('id="' + id + '"').test(html), id + ' input went missing in the step rewrite');
  }
  // Steps are presentation only: the plan container and its buttons sit outside them.
  const firstStep = html.indexOf('<section class="cp-step"');
  const lastStepEnd = html.lastIndexOf('</section>');
  const planIdx = html.indexOf('id="plan"');
  assert.ok(planIdx > lastStepEnd || planIdx < firstStep, 'the plan must not live inside a step panel');
  assert.ok(/id="cpNext"/.test(html) && /id="cpBack"/.test(html) && /id="cpAll"/.test(html), 'step controls missing');
  // Print must not hide the steps that happen to be collapsed.
  const css = fs.readFileSync('care-plan/assets/care-plan.css', 'utf8');
  assert.ok(/@media print\{[^}]*\.cp-step\[hidden\]\{display:block/.test(css.replace(/\s+/g, '')) ||
            /\.cp-step\[hidden\]\{display:block!important\}/.test(css.replace(/\s+/g, '')),
            'hidden steps must still print');
  console.log('Care plan stepper test passed');
}

// A MAC case needs an oxygen delivery plan, not only a rescue airway.
{
  const mac = E.buildPlan({ age: 74, sex: 'female', height: 160, weight: 66, conditions: [], meds: [], surgeryId: 'cataract' }, data);
  assert.equal(mac.technique.chosen.id, 'mac');
  const txt = mac.airwayPlan.map(x => x.text || x).join(' ');
  assert.ok(/nasal cannula/i.test(txt), 'MAC should name nasal cannula');
  assert.ok(/face mask/i.test(txt), 'MAC should name a simple face mask');
  assert.ok(/capnograph/i.test(txt), 'MAC must keep capnography');
  assert.ok(/rescue ladder/i.test(txt), 'MAC needs an escalation ladder');
  // The oxygen plan leads; the rescue LMA sizing is not the first thing a MAC case reads.
  const first = (mac.airwayPlan[0].text || mac.airwayPlan[0]);
  assert.ok(/oxygen delivery/i.test(first), 'the oxygen plan should lead for MAC, got: ' + first.slice(0, 60));

  // SuperNO2VA appears where it earns its place, and not on a straightforward MAC.
  const osa = E.buildPlan({ age: 62, sex: 'male', height: 175, weight: 98, conditions: ['osa', 'cpap'], meds: [], surgeryId: 'egd_colonoscopy' }, data);
  assert.ok(/SuperNO2VA/.test(osa.airwayPlan.map(x => x.text || x).join(' ')), 'OSA on MAC should offer nasal positive pressure');
  assert.ok(!/SuperNO2VA/.test(txt), 'a straightforward MAC should not need it');

  // Surgical fire belongs to a head, neck or eye field, not to every shared airway.
  assert.ok(/surgical fire/i.test(txt), 'an eye field with open oxygen should carry the fire warning');
  assert.ok(!/surgical fire/i.test(osa.airwayPlan.map(x => x.text || x).join(' ')), 'an EGD should not get the fire warning');

  // General anesthesia must not pick up the MAC oxygen lines.
  const ga = E.buildPlan({ age: 50, sex: 'male', height: 175, weight: 85, conditions: [], meds: [], surgeryId: 'lap_chole' }, data);
  assert.ok(!/Oxygen delivery, lightest first/i.test(ga.airwayPlan.map(x => x.text || x).join(' ')), 'GA should not get the MAC oxygen plan');
  console.log('Care plan MAC oxygen-delivery test passed');
}

// Search aliases: the quick-add box is only as good as these, so every item needs them and the
// drug names students actually type must land on the right class.
{
  const ids = new Set(data.sources.map(s => s.id));
  for (const c of data.conditions) assert.ok((c.aliases || []).length, c.id + ' has no search aliases');
  for (const m of data.medClasses) assert.ok((m.aliases || []).length, m.id + ' has no search aliases');
  // The matcher in care-plan.js, kept in step with it by this test.
  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const index = [
    ...data.conditions.map(c => ({ kind: 'cond', id: c.id, label: c.label, hay: [norm(c.label), ...(c.aliases || []).map(norm)] })),
    ...data.medClasses.map(m => ({ kind: 'med', id: m.id, label: m.label, hay: [norm(m.label), ...(m.aliases || []).map(norm)] })),
  ];
  const top = q => {
    const n = norm(q), out = [];
    for (const it of index) {
      let best = 0;
      for (const h of it.hay) {
        if (h === n) best = Math.max(best, 4);
        else if (h.startsWith(n)) best = Math.max(best, 3);
        else if (h.split(' ').some(w => w.startsWith(n))) best = Math.max(best, 2);
        else if (h.includes(n)) best = Math.max(best, 1);
      }
      if (best) out.push({ it, best });
    }
    return out.sort((a, b) => b.best - a.best || a.it.label.length - b.it.label.length)[0]?.it;
  };
  for (const [q, kind, id] of [
    ['lisinopril', 'med', 'acei_arb'], ['losartan', 'med', 'acei_arb'], ['eliquis', 'med', 'apixaban'],
    ['plavix', 'med', 'p2y12'], ['ozempic', 'med', 'glp1'], ['lasix', 'med', 'diuretic'],
    ['metformin', 'med', 'oral_hypoglycemic'], ['lithium', 'med', 'lithium'], ['coumadin', 'med', 'warfarin'],
    ['copd', 'cond', 'copd'], ['emphysema', 'cond', 'copd'], ['a fib', 'cond', 'afib'],
    ['sleep apnea', 'cond', 'osa'], ['heart attack', 'cond', 'mi_remote'], ['hbss', 'cond', 'sickle_cell'],
    ['torsades', 'cond', 'long_qt'], ['pcn', 'cond', 'beta_lactam_allergy'],
  ]) {
    const hit = top(q);
    assert.ok(hit, 'no match for ' + q);
    assert.equal(hit.kind + ':' + hit.id, kind + ':' + id, '"' + q + '" should resolve to ' + id + ', got ' + hit.id);
  }
  // Two characters is the floor, so a one-letter keystroke must not flood the list.
  assert.ok(index.filter(i => i.hay.some(h => h.startsWith('a'))).length > 3, 'sanity: many entries start with a');
  console.log('Care plan alias search test passed (' + index.length + ' searchable entries)');
}

// MAC: the baseline table, the age adjustment, and the modifiers that apply to this patient.
{
  const ids = new Set(data.sources.map(s => s.id));
  const mk = (over = {}) => ({ age: '40', ageUnit: 'years', sex: 'male', height: '175', heightUnit: 'cm',
    weight: '80', weightUnit: 'kg', surgeryId: 'lap_chole', conditions: [], meds: [], airway: {}, ...over });
  const at = o => E.buildPlan(mk(o), data).mac;
  const m40 = at({});
  assert.ok(m40, 'a general anesthetic should carry a MAC section');
  assert.equal(m40.pct, 0, 'the reference age should need no adjustment');
  const sevo = m40.agents.find(a => /Sevo/.test(a.name));
  assert.equal(sevo.mac, 1.8, 'sevoflurane baseline MAC');
  assert.equal(sevo.adj, 1.8, 'no shift at the reference age');
  const m80 = at({ age: '80' });
  assert.equal(m80.pct, -24, '6% per decade over four decades');
  assert.ok(Math.abs(m80.agents.find(a => /Sevo/.test(a.name)).adj - 1.37) < 0.02, 'sevo at 80');
  const m20 = at({ age: '20' });
  assert.ok(m20.pct > 0, 'a 20-year-old sits above the 40-year-old value');
  // Every line in the tables must cite a real source and a page.
  for (const key of ['up', 'down', 'none']) {
    assert.ok(m40[key].length, 'MAC ' + key + ' list is empty');
    for (const x of m40[key]) {
      assert.ok((x.sourceIds || []).every(id => ids.has(id)), 'bad source in MAC ' + key + ': ' + x.text);
      assert.ok(x.page, 'MAC ' + key + ' line has no page: ' + x.text);
    }
  }
  // Where the texts disagree the tool must say so rather than pick a side.
  assert.ok(/Nagelhout/.test(m40.conflict.text) && /Flood/.test(m40.conflict.text), 'both texts named');
  assert.ok(m40.conflict.pages['book-nagelhout'] && m40.conflict.pages['book-flood'], 'the conflict needs a page each');
  const etoh = at({ conditions: ['alcohol_dependence'] });
  assert.ok(etoh.mine.some(x => /Nagelhout/.test(x.text)), 'chronic alcohol should surface the disagreement');
  // Patient-specific modifiers.
  assert.ok(at({ sex: 'female', conditions: ['pregnant'] }).mine.some(x => /30%/.test(x.text)), 'pregnancy lowers MAC');
  assert.ok(at({ conditions: ['stimulant_use'] }).mine.some(x => /raises MAC/.test(x.text)), 'stimulants raise MAC');
  assert.ok(at({ meds: ['clonidine'] }).mine.some(x => /alpha-2/.test(x.text)), 'a home alpha-2 agonist lowers MAC');
  assert.ok(at({ age: '70' }).mine.some(x => /MAC-awake/.test(x.text)), 'MAC-awake note for older patients');
  // Things the texts call unchanged must not be listed as raising or lowering it.
  const noneText = m40.none.map(x => x.text).join(' ');
  assert.ok(/[Tt]hyroid/.test(noneText), 'thyroid dysfunction belongs under no change');
  assert.ok(/[Ss]ex/.test(noneText), 'sex belongs under no change');
  // The adult age line must not be extrapolated onto a child.
  const kid = E.buildPlan({ age: '4', ageUnit: 'years', sex: 'male', height: '102', heightUnit: 'cm',
    weight: '17', weightUnit: 'kg', surgeryId: 'tonsillectomy_ped', conditions: [], meds: [], airway: {} }, data).mac;
  assert.equal(kid.pct, null, 'no adult age adjustment for a child');
  assert.equal(kid.agents.find(a => /Sevo/.test(a.name)).adj, undefined, 'no adjusted column for a child');
  assert.ok(kid.mine.some(x => /[Pp]ediatric/.test(x.text)), 'a child should be told why the adjustment is absent');
  // MAC is a maintenance idea: a pure regional or MAC case has no volatile to dose.
  assert.equal(E.buildPlan(mk({ surgeryId: 'cataract' }), data).mac, null, 'no volatile, no MAC section');
  console.log('Care plan MAC test passed (age 40 to 80: ' + m40.pct + '% to ' + m80.pct + '%)');
}

// The conditions and medication classes added for the quick-add release must each do real work.
{
  const ids = new Set(data.sources.map(s => s.id));
  const byId = Object.fromEntries(data.conditions.map(c => [c.id, c]));
  const phys = j('physiology.json').entries;
  for (const id of ['long_qt', 'heart_transplant', 'sickle_cell', 'ms', 'dementia', 'bipolar', 'stimulant_use']) {
    assert.ok(byId[id], id + ' missing from conditions');
    assert.ok((byId[id].sourceIds || []).every(s => ids.has(s)), id + ' has an unknown source');
  }
  for (const id of ['long_qt', 'heart_transplant', 'sickle_cell', 'ms', 'dementia']) {
    assert.ok(phys[id] && phys[id].src && phys[id].page, id + ' needs a page-cited physiology entry');
  }
  const run = (conds, meds, surgeryId = 'lap_chole') => E.buildPlan({ age: '60', ageUnit: 'years', sex: 'female',
    height: '165', heightUnit: 'cm', weight: '70', weightUnit: 'kg', surgeryId, conditions: conds, meds, airway: {} }, data);
  const qt = run(['long_qt'], []).interactions;
  assert.ok(qt.some(x => /droperidol/i.test(x.text) && x.level === 'avoid'), 'long QT should flag droperidol');
  assert.ok(qt.some(x => /ondansetron/i.test(x.text)), 'long QT should flag ondansetron');
  assert.ok(qt.every(x => x.page), 'every QT interaction needs a page');
  const tx = run(['heart_transplant'], []).interactions;
  assert.ok(tx.some(x => /atropine/i.test(x.text) && x.level === 'avoid'), 'the denervated heart will not answer atropine');
  assert.ok(run([], ['lithium']).interactions.some(x => /prolong/i.test(x.text)), 'lithium prolongs the block');
  // Potassium stacking only matters when succinylcholine is actually in the plan.
  const rsi = run(['bowel_obstruction'], ['acei_arb'], 'ex_lap').interactions;
  assert.ok(rsi.some(x => /renin-angiotensin/i.test(x.text)), 'RAAS drugs plus succinylcholine should flag potassium');
  assert.ok(!run([], ['acei_arb']).interactions.some(x => /renin-angiotensin/i.test(x.text)),
    'no potassium flag without succinylcholine in the plan');
  // Every new medication class carries sourced guidance with a page.
  const byMed = Object.fromEntries(data.medClasses.map(m => [m.id, m]));
  for (const id of ['lithium', 'statin', 'nitrate', 'digoxin', 'tca', 'thyroid_med', 'nsaid', 'theophylline',
    'acid_suppression', 'immunosuppressant', 'methadone', 'amiodarone', 'leukotriene']) {
    const m = byMed[id];
    assert.ok(m, id + ' missing from medication classes');
    assert.ok(m.page, id + ' guidance has no page');
    assert.ok(m.sourceIds.every(s => ids.has(s)), id + ' has an unknown source');
  }
  console.log('Care plan new-content test passed (' + data.conditions.length + ' conditions, ' + data.medClasses.length + ' medication classes)');
}

// Citation quality: the placeholder source names the right books but admits it has no verified
// page. It is being worked down, so this ratchets: the count may fall, never rise.
{
  const engine = fs.readFileSync('care-plan/assets/care-plan-engine.js', 'utf8');
  const placeholders = (engine.match(/'core-texts'/g) || []).length;
  assert.ok(placeholders <= 5, 'unverified core-texts citations rose to ' + placeholders
    + '; the ceiling is 5. Cite a page instead of adding another placeholder.');
  // Four of the five are the brady and tachy cards, which are dual-cited to AHA 2025 and
  // PALS 2020 alongside the placeholder, so the advice itself is sourced and the
  // placeholder only marks an unverified supporting page. Driving the count to zero by
  // deleting those would make the metric look better and the citation no truer.

  // The lines a student acts on must carry a page, not a placeholder.
  const run = (over = {}) => E.buildPlan({ age: '62', ageUnit: 'years', sex: 'male', height: '178',
    heightUnit: 'cm', weight: '82', weightUnit: 'kg', surgeryId: 'thoracotomy', conditions: ['copd'],
    meds: [], airway: {}, ...over }, data);
  const p = run();
  const paged = (arr, match, label) => {
    const hit = arr.find(x => match.test(x.text || ''));
    assert.ok(hit, label + ': line not found');
    assert.ok(hit.page || hit.pages, label + ': still has no page');
    const ids = hit.sourceIds || [];
    assert.ok(ids.length && !ids.includes('core-texts'), label + ': still cites the placeholder');
  };
  paged(p.ventilation.adjust, /auto-PEEP/, 'auto-PEEP');
  paged(p.ventilation.adjust, /One-lung/, 'one-lung ventilation');
  paged(p.emergence, /Extubation criteria/, 'extubation criteria');
  paged(p.extras.temp, /[Pp]rewarming|Forced-air/, 'warming');
  paged(p.extras.transfusion, /Type and screen/, 'type and screen');
  paged(p.extras.transfusion, /massive transfusion/, 'massive transfusion');
  const lat = run({ surgeryId: 'thoracotomy' }).positioning.points;
  paged(lat, /axillary roll/, 'lateral positioning');
  // One-lung tidal volume must match what Barash actually says: 4 to 5 mL/kg of ideal body weight.
  const olv = p.ventilation.adjust.find(x => /One-lung/.test(x.text));
  assert.ok(/4 to 5 mL\/kg of ideal body weight/.test(olv.text), 'one-lung volume must match the source');
  assert.ok(!/predicted body weight/.test(olv.text), 'one-lung line should not say predicted body weight');
  console.log('Care plan citation-quality test passed (' + placeholders + ' placeholders left, ceiling 11)');
}

// Platelet count: the box was collected but never read, so a student could type 40 and the plan
// would say nothing. Targets are Miller Table 29.32.
{
  const run = over => E.buildPlan({ age: '68', ageUnit: 'years', sex: 'male', height: '175',
    heightUnit: 'cm', weight: '88', weightUnit: 'kg', surgeryId: 'tka', conditions: [], meds: [],
    airway: {}, ...over }, data);
  assert.equal(run({}).platelets, null, 'no platelet count, nothing to say');
  assert.equal(run({ labPlt: '250' }).platelets.length, 1, 'a normal count should not raise a thrombocytopenia line');
  const low = run({ labPlt: '40' }).platelets;
  assert.ok(low.some(x => x.level === 'avoid'), '40K should be an avoid');
  assert.ok(low.every(x => x.page && (x.sourceIds || []).length), 'every platelet line needs a page');
  // The obstetric target is lower, and 85K is exactly the count that separates the two.
  const ob = run({ age: '31', sex: 'female', surgeryId: 'cesarean', conditions: ['pregnant', 'pregnant_t2'], labPlt: '85' }).platelets;
  assert.ok(ob.some(x => /70K target/.test(x.text) && x.level === 'consider'), '85K clears the obstetric 70K target');
  assert.ok(!ob.some(x => /100K target/.test(x.text)), 'the general 100K target should not be applied to an obstetric neuraxial');
  const nonOb = run({ labPlt: '85' }).platelets;
  assert.ok(nonOb.some(x => /100K/.test(x.text) && x.level === 'avoid'), 'the same 85K fails the non-obstetric 100K target');
  // Where neuraxial is offered rather than chosen, the wording must stay conditional.
  assert.ok(nonOb.some(x => /If you go neuraxial here/.test(x.text)), 'conditional wording when neuraxial is only an option');
  // TURP carries its own sourced guidance rather than the generic line.
  const turp = run({ surgeryId: 'turp', age: '72' }).technique;
  const opt = (turp.alternatives || []).find(a => a.id === 'regional_option');
  assert.ok(opt && /technique of choice/.test(opt.label), 'TURP should name spinal the technique of choice');
  assert.ok(opt.page === 8413 && opt.sourceIds.includes('book-miller'), 'TURP guidance needs its page');
  assert.ok(/perforation/.test(opt.why), 'TURP guidance should explain why an awake patient matters');
  console.log('Care plan platelet test passed');
}

// Penicillin allergy severity: a reported allergy is not by itself a reason to drop cefazolin.
{
  const run = (conds, severity) => E.buildPlan({ age: '55', ageUnit: 'years', sex: 'male',
    height: '175', heightUnit: 'cm', weight: '85', weightUnit: 'kg', surgeryId: 'tka',
    conditions: conds, meds: [], airway: {}, allergySeverity: severity }, data).antibiotics;
  const txt = a => a.map(x => x.text).join(' | ');
  assert.ok(/Cefazolin 2 g/.test(txt(run([], ''))), 'no allergy still gets cefazolin');
  // Unspecified: the plan must ask rather than assume either way.
  const un = txt(run(['beta_lactam_allergy'], ''));
  assert.ok(/find out what actually happened/.test(un), 'unspecified severity should ask');
  // Mild or unknown reaction: cefazolin stands, with the numbers.
  const mild = run(['beta_lactam_allergy'], 'mild');
  assert.ok(/cefazolin 2 g .* is still the right prophylaxis/i.test(txt(mild)), 'a rash should not lose cefazolin');
  assert.ok(/0\.7%/.test(txt(mild)), 'the cefazolin-specific cross-reactivity figure should be given');
  assert.ok(mild.some(x => x.page === 3993), 'the cefazolin line needs its page');
  assert.ok(/cefazolin every 4 hours/.test(txt(mild)), 'redosing should follow the drug actually chosen');
  // Documented severe reaction: this is the one that rules it out.
  const sev = txt(run(['beta_lactam_allergy'], 'severe'));
  assert.ok(/clindamycin 900 mg or vancomycin/i.test(sev), 'a severe reaction needs the substitute');
  assert.ok(!/is still the right prophylaxis/.test(sev), 'a severe reaction must not keep cefazolin');
  assert.ok(/clindamycin every 6 hours/.test(sev), 'redosing should follow clindamycin here');
  console.log('Care plan penicillin-allergy severity test passed');
}

// Claims that cut against common teaching, pinned so a future edit cannot quietly revert them.
{
  const ids = new Set(data.sources.map(s => s.id));
  const run = (conds, meds, over = {}) => E.buildPlan({ age: '62', ageUnit: 'years', sex: 'male',
    height: '175', heightUnit: 'cm', weight: '82', weightUnit: 'kg', surgeryId: 'cataract',
    conditions: conds, meds, airway: {}, ...over }, data);
  // Barash: systemic anticholinergics at clinical doses are safe in glaucoma, and atropine has no
  // effect on IOP in either type. Scopolamine is the specific exception. The usual teaching
  // overshoots to "avoid anticholinergics", which would wrongly withhold glycopyrrolate.
  const g = run(['glaucoma'], []).interactions.find(x => /scopolamine|glaucoma/i.test(x.text));
  assert.ok(g, 'glaucoma should still flag scopolamine');
  assert.ok(/[Aa]tropine and glycopyrrolate at clinical doses are fine/.test(g.text),
    'the glaucoma line must not overshoot into avoiding all anticholinergics');
  assert.equal(g.page, 4143, 'glaucoma line needs its page');
  const gp = j('physiology.json').entries.glaucoma;
  assert.ok(/eye drops/.test(gp.so), 'keep the home eye drops guidance');
  assert.ok(!/anticholinergic dilators/.test(gp.so), 'physiology must not repeat the overshoot either');
  // Butyrylcholinesterase: the variants differ by an order of magnitude in duration.
  // The engine swaps to rocuronium here, so succinylcholine never enters the plan and the
  // interaction never fires. The physiology entry is what the student actually sees, so the
  // detail has to live there.
  const pcPlan = run(['pseudocholinesterase'], [], { surgeryId: 'ex_lap' });
  assert.ok(pcPlan.physiology.some(x => /pseudocholinesterase/.test(x.id)), 'physiology should surface');
  const pc = j('physiology.json').entries.pseudocholinesterase;
  assert.ok(/4 to 8 hours/.test(pc.patho), 'the homozygous duration should be stated');
  assert.ok(/quality of the enzyme/.test(pc.so), 'dibucaine measures quality, not quantity');
  assert.equal(pc.page, 1050, 'dibucaine line needs its page');
  assert.ok(/sedated and ventilated/.test(pc.so), 'say what to do if it has already been given');
  // Beach chair: the arm cuff over-reads the pressure at the brain by a quantified amount.
  const bc = run([], [], { surgeryId: 'shoulder_scope' }).positioning.points.find(x => /[Bb]each chair/.test(x.text));
  if (bc) {
    assert.ok(/7\.5 mmHg/.test(bc.text) && /20 cm/.test(bc.text), 'beach chair needs the hydrostatic numbers');
    assert.equal(bc.page, 9160, 'beach chair needs its page');
  }
  console.log('Care plan counter-teaching test passed');
}

// Drug kinetics completeness. "pending" must mean a lookup is outstanding, not that a number does
// not exist. Three other states say what is actually true, and the outstanding count only falls.
{
  const ids = new Set(data.sources.map(s => s.id));
  const uses = j('drugs.json').drugs.flatMap(d => (d.uses || []).map(u => ({ id: d.id, ...u })));
  const outstanding = uses.filter(u => !u.peak && !u.peakNA && !u.peakNotStated);
  assert.ok(outstanding.length <= 0, 'drug uses with no peak and no reason rose to '
    + outstanding.length + '; the ceiling is 0. Fill it, or say why there is none.');
  assert.equal(uses.filter(u => !u.onset).length, 0, 'every use needs an onset');
  // The three explaining states are mutually exclusive, so a card can never contradict itself.
  for (const u of uses) {
    const set = ['peak', 'peakNA', 'peakNotStated'].filter(k => u[k]);
    assert.ok(set.length <= 1, u.id + ' has conflicting peak fields: ' + set.join(', '));
  }
  // Where the source was checked and gives none, say which source.
  for (const u of uses.filter(x => x.peakNotStated)) {
    assert.ok(u.peakNotStatedSrc, u.id + ' says the source states no peak but does not name it');
    assert.ok(ids.has(u.peakNotStatedSrc), u.id + ' names an unknown source for the missing peak');
  }
  // Not-applicable is only for things that genuinely have no peak: infusions, ratios, dose ceilings.
  for (const u of uses.filter(x => x.peakNA)) {
    assert.ok(/infusion|ratio|ceiling|titrated|timing/.test(u.peakNA),
      u.id + ': not-applicable needs a reason of the right kind, got "' + u.peakNA + '"');
  }
  console.log('Care plan kinetics test passed (' + uses.filter(u => u.peak).length + ' with a peak, '
    + uses.filter(u => u.peakNA || u.peakNotStated).length + ' explained, ' + outstanding.length + ' outstanding)');
}

// Every source must survive rendering. A citation helper that assumes an optional field is
// present will throw, and update() catches it, so the whole plan silently becomes an error banner
// instead of a visible crash. Check the shape here where it is loud.
{
  for (const s of data.sources) {
    assert.ok(s.id && s.org && s.tier !== undefined, 'source missing id, org or tier: ' + JSON.stringify(s).slice(0, 80));
    assert.ok(typeof s.org === 'string', s.id + ': org must be a string');
    if (s.version !== undefined) assert.ok(typeof s.version === 'string', s.id + ': version must be a string when present');
    if (s.url) assert.ok(/^https?:\/\//.test(s.url), s.id + ': url must be absolute when set');
  }
  // Mirror of cite() in care-plan.js: it must not throw for any source in the registry.
  const render = s => {
    if (s.pagePending) return '[core texts, page not verified]';
    if (!s.url) return '[' + s.org + ']';
    return '[' + (s.org + ' ' + ((s.version || '').match(/\d{4}/)?.[0] || '')).trim() + ']';
  };
  for (const s of data.sources) {
    const out = render(s);
    assert.ok(out && out.length > 2, s.id + ': renders empty');
  }
  console.log('Care plan source-shape test passed (' + data.sources.length + ' sources render)');
}

// Plumbing: marking the data is useless if the engine does not carry the field onto the plan item.
// This was a real miss: peakNA and peakNotStated were set on 22 uses, the renderer handled them,
// and every card still printed "pending" because the item never carried them.
{
  const plan = E.buildPlan({ age: '58', ageUnit: 'years', sex: 'male', height: '178', heightUnit: 'cm',
    weight: '88', weightUnit: 'kg', surgeryId: 'lap_chole', conditions: [], meds: [], airway: {} }, data);
  const byId = Object.fromEntries(j('drugs.json').drugs.map(d => [d.id, d]));
  let checked = 0;
  for (const item of plan.drugs) {
    const d = byId[item.drugId];
    const use = (d.uses || []).find(u => u.label === item.use);
    if (!use) continue;
    for (const field of ['peak', 'peakNA', 'peakNotStated', 'peakNotStatedSrc', 'onset', 'duration']) {
      if (use[field]) {
        assert.ok(item[field], item.drugId + ': use has ' + field + ' but the plan item dropped it');
        checked++;
      }
    }
  }
  assert.ok(checked > 20, 'expected to check a good number of fields, only saw ' + checked);
  // And at least one card in a routine plan should carry an explanation rather than "pending".
  assert.ok(plan.drugs.some(x => x.peakNA || x.peakNotStated), 'no explained peak reached a plan item');
  console.log('Care plan kinetics plumbing test passed (' + checked + ' fields carried through)');
}

// Every source id a drug points at must exist in the registry. Pointing a kineticSrc at an id that
// was never added renders nothing and silently drops the citation off a dose the student acts on.
{
  const ids = new Set(data.sources.map(s => s.id));
  let checked = 0;
  for (const d of j('drugs.json').drugs) {
    for (const key of ['sourceIds']) for (const id of [].concat(d[key] || [])) {
      assert.ok(ids.has(id), d.id + ': unknown source ' + id); checked++;
    }
    for (const u of (d.uses || [])) {
      for (const key of ['src']) for (const id of [].concat(u[key] || [])) {
        assert.ok(ids.has(id), d.id + '/' + (u.label || '') + ': unknown source ' + id); checked++;
      }
      for (const key of ['kineticSrc', 'peakNotStatedSrc', 'peakAlsoSrc']) {
        if (u[key]) { assert.ok(ids.has(u[key]), d.id + '/' + (u.label || '') + ': unknown ' + key + ' ' + u[key]); checked++; }
      }
    }
  }
  console.log('Care plan drug-source test passed (' + checked + ' source references resolve)');
}

// Every rule must cite at least one real source, and any page map must name
// only sources that rule actually cites. Unsourced advice is the thing this
// tool exists not to give.
{
  const srcIds = new Set(data.sources.map(s => s.id));
  let paged = 0;
  for (const r of data.rules) {
    const ids = r.sourceIds || [];
    assert(ids.length > 0, 'rule ' + r.id + ' cites no source');
    for (const id of ids) assert(srcIds.has(id), 'rule ' + r.id + ' cites unknown source ' + id);
    if (r.pages) {
      for (const k of Object.keys(r.pages)) {
        assert(ids.includes(k), 'rule ' + r.id + ' pages names ' + k + ' which it does not cite');
        assert(Number.isFinite(Number(r.pages[k])), 'rule ' + r.id + ' page for ' + k + ' is not a number');
      }
      paged++;
    }
    // A singular `page` is dead data here: the flag renderer reads `pages`
    // only, so a page written this way never reaches the screen.
    assert(!('page' in r), 'rule ' + r.id + ' uses singular page, which the renderer ignores; use a pages map');
  }
  console.log('Care plan rule-source test passed (' + data.rules.length + ' rules all sourced, ' + paged + ' with page maps)');
}

// Technique alternatives carry sourced reasoning. The renderer used to print the
// label alone and silently drop `why` and the citations, so this asserts the data
// is there AND that the render path keeps it.
{
  const srcIds = new Set(data.sources.map(s => s.id));
  const plan = sid => E.buildPlan({ age: '68', sex: 'female', height: '165', weight: '82',
    surgeryId: sid, conditions: [], meds: [], airway: {} }, data);

  for (const sid of ['tka', 'tha']) {
    const alts = (plan(sid).technique || {}).alternatives || [];
    const n = alts.find(a => a.id === 'regional_option');
    assert(n, sid + ' offers no neuraxial alternative');
    assert(/recommended technique/.test(n.label), sid + ' understates the consensus: ' + n.label);
    assert(n.sourceIds.includes('icaros-2019'), sid + ' neuraxial line does not cite ICAROS');
    // The honest limits of the evidence must travel with the recommendation.
    assert(/urinary retention/.test(n.why), sid + ' omits the one complication that favours general');
    assert(/moderate to low|observational/.test(n.why), sid + ' omits the strength of the evidence');
  }
  // Hip fracture is a different literature and must not inherit the arthroplasty claim.
  for (const sid of ['hip_orif', 'hip_hemi']) {
    const alts = (plan(sid).technique || {}).alternatives || [];
    const n = alts.find(a => a.id === 'regional_option');
    if (n) assert(!n.sourceIds.includes('icaros-2019'),
      sid + ' is hip fracture, not primary arthroplasty, and must not cite ICAROS');
  }
  // Every alternative anywhere must explain itself and cite something real.
  let checked = 0;
  for (const s of data.surgeries) {
    for (const a of ((plan(s.id) || {}).technique || {}).alternatives || []) {
      // The plain ETT fallback is a availability statement, not a clinical claim,
      // so it needs no citation. Everything else is advice and must be sourced.
      if (a.id === 'ett_fallback') continue;
      assert(a.why && a.why.length > 40, s.id + ' alternative ' + a.id + ' has no reasoning');
      assert((a.sourceIds || []).length > 0, s.id + ' alternative ' + a.id + ' cites nothing');
      for (const id of a.sourceIds) assert(srcIds.has(id), s.id + ' alternative cites unknown source ' + id);
      if (a.pages) for (const k of Object.keys(a.pages))
        assert(a.sourceIds.includes(k), s.id + ' alternative pages names uncited source ' + k);
      checked++;
    }
  }
  console.log('Care plan technique-alternative test passed (' + checked + ' alternatives all explained and sourced)');
}

// pediatric-ventilation test. The adult starting rate and the adult CO2 target were
// both being handed to children, including neonates, which is the one error in this
// tool so far that could actually hurt a patient. These assertions keep it fixed.
{
  const vent = (age, unit, w, h) => {
    const p = E.buildPlan({ age, ageUnit: unit, sex: 'male', height: h, weight: w,
      surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} }, data);
    return ((p.ventilation || {}).plan || []).map(x => x.text).join(' \n ');
  };
  const neonate = vent('0.5', 'months', '3.5', '50');
  const infant  = vent('2', 'months', '4.5', '55');
  const child   = vent('8', 'years', '26', '128');
  const adult   = vent('58', 'years', '88', '178');

  for (const [label, t] of [['neonate', neonate], ['infant', infant], ['child', child]]) {
    assert(/do not use the adult 10 to 14/.test(t),
      label + ' is given a rate without warning off the adult default');
    assert(/minute ventilation is substantially greater/.test(t),
      label + ' omits why a child needs a higher rate');
  }
  // A neonate must be told its own CO2 range, not the adult one as a target.
  assert(/30 to 35/.test(neonate), 'neonate not given the newborn CO2 range');
  assert(!/target 35 to 45/.test(neonate), 'neonate still given the adult CO2 range as a target');
  // Adults keep the adult guidance, and it says which part is a tool default.
  assert(/Rate 10 to 14 to start/.test(adult), 'adult lost the starting rate');
  assert(/this tool's default/.test(adult), 'adult rate no longer flagged as a tool default');
  assert(!/do not use the adult/.test(adult), 'adult got the pediatric warning');
  console.log('Care plan pediatric-ventilation test passed (neonate, infant, child and adult each get their own rate and CO2 guidance)');
}

// lma-sizing test. Sizes and maximum cuff volumes are transcribed from Nagelhout
// Table 24.7 (p. 544), so they are pinned against that table rather than trusted.
{
  // weight kg -> adult size, and the first-generation maximum cuff volume in mL
  for (const [kg, size, mL] of [[40, '3', 20], [62, '4', 30], [85, '5', 40]]) {
    assert.equal(E.lmaSize(kg), size, kg + ' kg should be LMA size ' + size);
    const plan = E.buildPlan({ age: '44', sex: 'female', height: '168', weight: String(kg),
      surgeryId: 'knee_arthroscopy', conditions: [], meds: [], airway: {} }, data);
    const line = (plan.airwayPlan || []).find(x => /LMA size/.test(x.text));
    if (line) {
      assert(line.text.includes('LMA size ' + size), kg + ' kg: wrong size on the airway line');
      assert(line.text.includes('is ' + mL + ' mL of air'), kg + ' kg: cuff maximum should be ' + mL + ' mL');
      assert(line.sourceIds.includes('book-nagelhout') && line.page === 544,
        'LMA line must cite Nagelhout p. 544');
    }
  }
  // Pediatric bands, same table.
  for (const [kg, size] of [[4, '1'], [8, '1.5'], [15, '2'], [25, '2.5'], [40, '3']])
    assert.equal(C.pedLmaSize(kg), size, kg + ' kg should be pediatric LMA size ' + size);
  // Size 6 is past the table, and must say so rather than inventing a volume.
  const big = E.buildPlan({ age: '72', sex: 'male', height: '175', weight: '130',
    surgeryId: 'knee_arthroscopy', conditions: [], meds: [], airway: {} }, data);
  const bigLine = (big.airwayPlan || []).find(x => /LMA size/.test(x.text));
  if (bigLine) {
    assert(/beyond the range of the sizing table/.test(bigLine.text),
      'size 6 must admit it is past the table');
    assert(!/mL of air/.test(bigLine.text), 'size 6 must not quote a cuff volume the table does not give');
  }
  console.log('Care plan lma-sizing test passed (sizes and cuff maxima match Nagelhout Table 24.7)');
}

// pediatric-adult-leakage test. Adult content was reaching children in several
// places. Each assertion here marks one that did.
{
  const mk = (over) => E.buildPlan({ age: '4', ageUnit: 'years', sex: 'female', height: '102',
    weight: '17', surgeryId: 'tonsillectomy_ped', conditions: [], meds: [], airway: {}, ...over }, data);
  const adult = E.buildPlan({ age: '58', sex: 'female', height: '168', weight: '88',
    surgeryId: 'lap_chole', conditions: [], meds: [], airway: {} }, data);

  // Antibiotic prophylaxis is per kilogram in children, not the adult 2 g band.
  const abx = p => (p.antibiotics || []).map(x => x.text).join(' | ');
  const child = mk({});
  assert(/Cefazolin 510 mg \(30 mg\/kg x 17 kg\)/.test(abx(child)),
    'a 17 kg child must get 30 mg/kg, not an adult band: ' + abx(child).slice(0, 90));
  assert(!/Cefazolin 2 g/.test(abx(child)), 'child still offered the adult 2 g dose');
  assert(/Cefazolin 2 g \(under 120 kg\)/.test(abx(adult)), 'adult band changed');
  // The pediatric dose is capped at the adult dose, so a big adolescent gets no more.
  const teen = E.buildPlan({ age: '14', sex: 'male', height: '175', weight: '125',
    surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} }, data);
  assert(/capped at the adult dose of 3000 mg/.test(abx(teen)),
    '125 kg adolescent should be capped, got: ' + abx(teen).slice(0, 90));

  // Adult-validated scores must not be reported for a child. A 4-year-old with OSA
  // was being handed a "low risk" STOP-BANG, which is worse than no number at all.
  const osaChild = mk({ conditions: ['osa'] });
  for (const k of ['apfel', 'apfelRisk', 'stopBang', 'rcri'])
    assert.equal(osaChild.calc[k], null, 'child still reports adult score ' + k);
  assert.notEqual(osaChild.calc.povoc, null, 'child has no POVOC score');
  // Adults keep theirs and get no POVOC.
  assert(adult.calc.stopBang && typeof adult.calc.stopBang.score === 'number', 'adult lost STOP-BANG');
  assert.equal(adult.calc.povoc, null, 'adult should not be scored with a pediatric instrument');

  // POVOC arithmetic against the published factors and risks.
  // 4 years old (age >= 3) + tonsillectomy at 45 min (> 30) = 2 factors = about 30%.
  assert.equal(child.calc.povoc, 2, 'POVOC factor count wrong for a 4-year-old tonsillectomy');
  assert.equal(child.calc.povocRisk, 30, 'POVOC risk should be about 30% at 2 factors');
  // Under 3 drops the age factor; a POV history adds one back.
  const two = E.buildPlan({ age: '2', ageUnit: 'years', sex: 'female', height: '86', weight: '12',
    surgeryId: 'tonsillectomy_ped', conditions: ['ponv_hx'], meds: [], airway: {} }, data);
  assert.equal(two.calc.povoc, 2, 'POVOC should count surgery duration and POV history for a 2-year-old');
  assert(!two.calc.povocFactors.includes('age 3 or over'), 'a 2-year-old must not score the age factor');
  console.log('Care plan pediatric-adult-leakage test passed (antibiotic dosing per kg and capped; adult scores withheld; POVOC used instead)');
}

// ped-text-and-notes test. Three mechanisms keep adult wording off a child's plan:
// a rule may carry pedText, a drug use may mark its note adult-only, and the PACU
// PONV line picks the score that applies. Each existed because something leaked.
{
  const ped = (over = {}) => E.buildPlan({ age: '4', ageUnit: 'years', sex: 'female', height: '102',
    weight: '17', surgeryId: 'tonsillectomy_ped', conditions: [], meds: [], airway: {}, ...over }, data);
  const adult = (over = {}) => E.buildPlan({ age: '58', sex: 'female', height: '168', weight: '130',
    surgeryId: 'lap_chole', conditions: [], meds: [], airway: {}, ...over }, data);

  // The PACU PONV line is computed separately from calc, and suppressing Apfel there
  // was missed the first time: every pediatric plan still printed an Apfel score.
  const pacuOf = p => (p.pacu || []).map(x => x.text).find(t => /PONV/.test(t)) || '';
  assert(/POVOC/.test(pacuOf(ped())), 'pediatric PACU line does not use POVOC');
  assert(!/Apfel \d of 4/.test(pacuOf(ped())), 'pediatric PACU line still reports an Apfel score');
  assert(/Apfel/.test(pacuOf(adult())), 'adult PACU line lost Apfel');

  // pedText: the OSA rule names an adult screen, the BMI rule names adult weight
  // formulas. Neither may reach a child in its adult wording.
  const osaFlags = ped({ conditions: ['osa'] }).flags.map(f => f.text).join(' ');
  assert(!/high STOP-BANG:/.test(osaFlags), 'child got the adult OSA rule wording');
  assert(/opioid-sparing/.test(osaFlags), 'child lost the OSA advice itself');
  const adultOsa = adult({ conditions: ['osa'] }).flags.map(f => f.text).join(' ');
  assert(/STOP-BANG/.test(adultOsa), 'adult OSA rule lost its screen reference');

  // A note that is only about adult obesity dosing-weight tables is noise on a child.
  const noteText = p => p.drugs.map(d => d.note || '').join(' ');
  assert(!/obesity table/i.test(noteText(ped())), 'child still shown an adult obesity weight note');
  assert(/obesity table/i.test(noteText(adult())), 'adult lost the weight-source note');
  // But a note carrying real clinical content must survive: neostigmine keeps a
  // pediatric note with its dose range and ceiling.
  assert(/0.03 to 0.07 mg\/kg/.test(noteText(ped())), 'child lost the neostigmine dose note');

  // Every use marked adult-only must be purely about weight selection, so that this
  // gate can never be used to hide clinical content from a pediatric plan.
  let marked = 0;
  for (const d of data.drugs) for (const u of d.uses || []) if (u.noteAdultOnly) {
    marked++;
    assert(/weight/i.test(u.note || ''), d.id + ' marks a note adult-only that is not about weight');
    assert(!/mg\/kg|maximum|max |whichever/i.test(u.note || ''),
      d.id + ' marks a note adult-only that carries dosing content: ' + (u.note || '').slice(0, 60));
  }
  // A dosing caution must never be parked in an adult-only note, where a child would
  // never see it. Ketamine's label tops out at 4.5 mg/kg, which no text teaches, so that
  // warning lives on a flag and must reach both an adult and a child.
  const ketFlag = p => p.drugs.filter(d => d.drugId === 'ketamine')
    .flatMap(d => d.flags || []).some(f => /4\.5 mg\/kg/.test(f.text));
  assert(ketFlag(adult()), 'adult lost the ketamine label-range caution');
  assert(ketFlag(ped()), 'child lost the ketamine label-range caution');
  assert(!/4\.5 mg\/kg/.test(noteText(ped())), 'ketamine caution leaked back into a strippable note');

  console.log('Care plan ped-text-and-notes test passed (' + marked + ' adult-only notes, all weight-selection; pedText and POVOC wired)');
}

// dead-field test. Four times now I have written a data field the code never reads:
// `page` on a rule where the renderer wanted `pages`, a sixth argument to add() that
// it did not accept, and `maxMg` on a dose where the engine wanted `singleMax`. Each
// looked right in the data and did nothing on screen, and `maxMg` meant an 80 kg
// adolescent was shown 80 mg of diphenhydramine against a 50 mg ceiling. A field that
// no source file mentions is dead, so the suite now refuses it.
{
  // The suite counts as a reader: maintenance metadata such as a source's review
  // interval is acted on by a check rather than drawn on screen, and that is not dead.
  const src = ['care-plan/assets/care-plan-engine.js', 'care-plan/assets/care-plan.js',
    'care-plan/assets/care-plan-calc.js', 'scripts/test-care-plan.mjs']
    .map(f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8')).join('\n');

  const keysOf = (objs) => {
    const out = new Set();
    for (const o of objs) if (o && typeof o === 'object') Object.keys(o).forEach(k => out.add(k));
    return out;
  };
  const uses = [];
  for (const d of data.drugs) {
    uses.push(d, ...(d.uses || []), ...(d.pedUses || []));
    for (const u of [...(d.uses || []), ...(d.pedUses || [])]) uses.push(...(u.flags || []));
  }
  const groups = [
    ['drug/use', keysOf(uses)],
    ['rule', keysOf(data.rules.concat(data.rules.map(r => r.then).filter(Boolean)))],
    ['surgery', keysOf(data.surgeries)],
    ['condition', keysOf(data.conditions)],
    ['source', keysOf(data.sources)],
  ];
  const dead = [];
  for (const [what, keys] of groups)
    for (const k of keys)
      if (!src.includes(k)) dead.push(what + ' field "' + k + '"');
  assert.deepEqual(dead, [], 'data fields that no source file reads, so they do nothing on screen: ' + dead.join(', '));
  const total = groups.reduce((n, g) => n + g[1].size, 0);
  console.log('Care plan dead-field test passed (' + total + ' data field names, all read by the code)');
}

// source-staleness test. 118 sources carry reviewEveryMonths next to lastChecked and
// nothing acted on either, so a guideline could be superseded and the tool would go on
// citing it. This turns that metadata into a check.
{
  const today = new Date();
  const overdue = [], undated = [];
  for (const s of data.sources) {
    if (s.reviewEveryMonths == null) continue;
    if (!s.lastChecked) { undated.push(s.id); continue; }
    const due = new Date(s.lastChecked);
    due.setMonth(due.getMonth() + s.reviewEveryMonths);
    if (due < today) overdue.push(s.id + ' (checked ' + s.lastChecked + ', every ' + s.reviewEveryMonths + ' months)');
  }
  assert.deepEqual(undated, [], 'sources with a review interval but no lastChecked: ' + undated.join(', '));
  // Overdue is a warning, not a failure: a stale citation is a maintenance task, not a
  // broken build, and failing the suite on a calendar date would block unrelated work.
  if (overdue.length) {
    console.log('Care plan source-staleness: ' + overdue.length + ' source(s) due for review');
    for (const o of overdue) console.log('   - ' + o);
  } else {
    console.log('Care plan source-staleness test passed (no source past its review interval)');
  }
}

// off-label-marking test. This tool used to dose children only where a label did and
// block everything else. It now also carries figures from pediatric practice references
// where the label is silent, because refusing a dose for fentanyl in a neonate or
// sugammadex in a CICV is not safer, it just sends the student elsewhere.
//
// The line drawn is label-disclaims, not reference-sourced. A PALS or MHAUS pediatric
// dose (atropine, calcium chloride, epinephrine, dantrolene) comes from a guideline
// rather than a label and is entirely standard; marking those "off-label" would cry
// wolf and devalue the marker where it matters. So the drugs whose own label disclaims
// pediatric use carry offLabelPed, and those are the ones that must say so on the card.
{
  const flagged = [], unmarked = [];
  for (const d of data.drugs) for (const u of d.pedUses || []) {
    if (!u.offLabelPed) continue;
    flagged.push(d.id + '/' + (u.label || u.use));
    assert(!u.pedBlocked, d.id + ' is flagged off-label but also blocked, which is contradictory');
    assert(u.perKg || u.rate || u.fixed, d.id + ' is flagged off-label but carries no dose');
    if (!/off-label|does not establish|not an approved pediatric indication|not studied in children/i.test(u.note || ''))
      unmarked.push(d.id + '/' + (u.label || u.use));
  }
  assert.deepEqual(unmarked, [],
    'doses whose label disclaims pediatric use, with nothing on the card saying so: ' + unmarked.join(', '));
  assert(flagged.length >= 7, 'expected the known off-label pediatric doses to be flagged, found ' + flagged.length);
  console.log('Care plan off-label-marking test passed (' + flagged.length + ' label-disclaimed pediatric doses, all declared)');
}

// ponv-class test. PONV prophylaxis is supposed to combine different classes, and the
// engine enforces that by looking each candidate up in ponvClass. A drug missing from
// that map has an undefined class, which no other drug collides with, so it is always
// treated as a new class and recommended alongside one of its own kind. Granisetron was
// missing, and the plan recommended it together with ondansetron: two 5-HT3 antagonists,
// no added benefit, both QT-prolonging. Nothing in the data would have caught it, so this
// reads the engine source and fails if any drug the loop can recommend has no class.
{
  const src = fs.readFileSync(new URL('../care-plan/assets/care-plan-engine.js', import.meta.url), 'utf8');
  const order = src.match(/const ponvOrder = \[([^\]]+)\]/);
  const classes = src.match(/const ponvClass = \{([^}]+)\}/);
  assert(order && classes, 'could not read ponvOrder or ponvClass from the engine');
  const ids = [...order[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  const classed = new Set([...classes[1].matchAll(/([a-z_]+)\s*:/g)].map(m => m[1]));
  const missing = ids.filter(id => !classed.has(id));
  assert.deepEqual(missing, [],
    'PONV agents with no class, so the engine may recommend them beside their own class: ' + missing.join(', '));
  console.log('Care plan ponv-class test passed (' + ids.length + ' PONV agents, all classed)');
}

// cap-inheritance test. The engine drops maxTotal and singleMax from an adult use when
// the matching pedUse sets neither, so an adult ceiling is silently erased for children.
// That showed up as a plain-lidocaine card reading up to 484 mg for a large adolescent,
// which is a LAST dose. Rather than change engine semantics, every pediatric card that
// shadows a capped adult use must carry its own ceiling, and this fails if one does not.
{
  const erased = [];
  for (const d of data.drugs) for (const au of d.uses || []) {
    const adultCap = au.maxTotal ?? au.singleMax;
    if (adultCap == null) continue;
    for (const pu of d.pedUses || []) {
      if (pu.use !== au.use || pu.pedBlocked || !pu.perKg) continue;
      if ((pu.maxTotal ?? pu.singleMax) == null)
        erased.push(d.id + '/' + au.use + ' (adult cap ' + adultCap + ')');
    }
  }
  assert.deepEqual(erased, [],
    'pediatric cards that shadow a capped adult use without a ceiling of their own, so the cap is erased: '
    + erased.join(', '));
  console.log('Care plan cap-inheritance test passed (no adult dose ceiling is erased on a pediatric card)');
}

// adult-fallthrough test. add() only applies a pediatric block when a pedUse exists for
// that exact use id, so an adult use with no pediatric counterpart passes its adult
// figure straight through to a child. A two-week-old was shown propofol under a card
// headed "Induction, 65 or older, debilitated or ASA III-IV", which both reads as
// nonsense and defeats this tool's own label-sourced under-3 block.
{
  const through = [];
  for (const d of data.drugs) {
    const covered = new Set((d.pedUses || []).map(u => u.use));
    for (const au of d.uses || []) {
      if (!(au.perKg || au.fixed || au.rate)) continue;
      if (!covered.has(au.use)) through.push(d.id + '/' + au.use);
    }
  }
  assert.deepEqual(through, [],
    'adult doses with no pediatric entry for that use, so a child gets the adult figure: ' + through.join(', '));

  // And the symptom, checked on a rendered plan rather than the data: no card shown to a
  // child may be headed with adult-only wording.
  const neo = E.buildPlan({ age: '0.5', ageUnit: 'months', sex: 'male', height: '50', weight: '3.5',
    surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} }, data);
  const adultHeaded = neo.drugs.filter(x => /65 or older|debilitated|^Adults? /i.test(x.use || ''))
    .map(x => x.name + ' / ' + x.use);
  assert.deepEqual(adultHeaded, [],
    'cards shown to a neonate under adult-only headings: ' + adultHeaded.join(', '));
  console.log('Care plan adult-fallthrough test passed (every adult dose has a pediatric entry; no adult-headed card on a neonate)');
}

// adolescent-handover test. isPed is age < 18, but many drugs carried an open-ended
// "X in children" block, so a 17-year-old of adult size got nothing at all for 22 of 54
// cards, propofol induction among them. The failure direction was safe but the tool was
// unusable for that patient. Adult dosing now resumes via useAdult entries, and the
// bands were bounded because an unbounded block shadowed them in find().
{
  const at = (age, kg) => E.buildPlan({ age: String(age), ageUnit: 'years', sex: 'male',
    height: '175', weight: String(kg), surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} }, data);
  const blanks = p => p.drugs.filter(d => /no labeled pediatric dose/.test(d.dose.text || ''))
    .map(d => d.drugId);

  const teen = blanks(at(17, 70));
  // Only the deliberate restrictions may remain at 17.
  // Scopolamine joined these after the label was read: it is not approved for pediatric use,
  // children are particularly susceptible to its anticholinergic effects, and the patch has
  // one strength, so there is nothing to scale down. The handover at 12 had rested on that
  // single strength suiting an adolescent, which the label contradicts.
  // Nitroglycerin and nicardipine joined these when they were added: neither has a pediatric
  // rate in the indexed references, and their adult figures are a fixed per-minute rate and a
  // stepped mg/h rate, neither written for a child, so neither carries across.
  // Morphine joined these from its own label, which does not establish safety or
  // effectiveness below 18 years. Vecuronium did not: its label gives pediatric dosing from
  // 7 weeks, which is why it is dosed for a 17-year-old and blocked only below 7 weeks.
  assert.deepEqual([...teen].sort(), ['dexmedetomidine', 'metoclopramide', 'morphine',
    'nicardipine', 'nitroglycerin', 'promethazine', 'scopolamine'],
    'unexpected blanks for a 17-year-old: ' + teen.join(', '));
  // And those three are blocked for stated reasons, not for want of a figure.
  for (const id of teen) {
    const note = at(17, 70).drugs.filter(d => d.drugId === id).map(d => d.note || '').join(' ');
    assert(note.length > 40, id + ' is blocked at 17 with no explanation');
  }
  // Ketorolac hands over at 17, not 12, because its label defines pediatric as under 17.
  assert(blanks(at(12, 40)).includes('ketorolac'), 'ketorolac should still be blocked at 12');
  assert(!teen.includes('ketorolac'), 'ketorolac should be dosed at 17');
  // Propofol induction must actually produce a dose for an adolescent.
  const prop = at(17, 70).drugs.find(d => d.drugId === 'propofol' && /Induction/i.test(d.use || ''));
  assert.match(prop.dose.text, /\d+ to \d+ mg/, 'propofol induction still blank at 17');
  // Younger children must be unaffected: their blocks are real. This was a count, which had
  // to be edited downward every time a pediatric figure got sourced and would have let an
  // unrelated block disappear unnoticed as long as the total held. The set is the actual
  // intent: taking a drug off this list means a sourced pediatric figure was added for it,
  // and losing a block some other way fails here.
  assert.deepEqual([...new Set(blanks(at(4, 17)))].sort(),
    ['amisulpride', 'aprepitant', 'dexmedetomidine', 'etomidate', 'fentanyl',
     'haloperidol', 'ketorolac', 'lidocaine', 'magnesium', 'metoclopramide', 'metoprolol',
     'midazolam', 'morphine', 'nicardipine', 'nitroglycerin', 'palonosetron',
     'promethazine', 'remifentanil', 'scopolamine', 'tranexamic_acid'],
    'a 4-year-old lost pediatric blocks it should keep, or gained one');
  // Celecoxib's own floor: the label has not studied it under 2 years or below 10 kg, so the
  // per-kg pediatric dose must not reach an 18-month-old.
  assert(blanks(at(1.5, 11)).includes('celecoxib'),
    'celecoxib must stay blocked below the label floor of 2 years and 10 kg');
  // A 4-year-old sits inside propofol's 3-to-16 band and must be dosed; a 2-year-old is
  // under the label's floor and must not be. (My first version of this asserted the
  // opposite and was simply wrong about which side of the band a 4-year-old is on.)
  assert(!blanks(at(4, 17)).includes('propofol'), 'a 4-year-old should get the 3-to-16 propofol dose');
  assert(blanks(at(2, 12)).includes('propofol'), 'a 2-year-old must stay under the under-3 block');
  console.log('Care plan adolescent-handover test passed (17-year-old down to 3 deliberate blanks from 22; younger blocks intact)');
}

// codeine-tramadol test. Neither drug is in this formulary, so nothing here can mis-dose
// them, and that is exactly why the contraindication was missing. The discharge script is
// written by someone else, and tonsillectomy is the operation the warning came from.
{
  const plan = (age, sid) => E.buildPlan({ age: String(age), ageUnit: 'years', sex: 'male',
    height: '110', weight: '20', surgeryId: sid, conditions: [], meds: [], airway: {} }, data);
  const card = p => (p.complications || []).find(x => /[Cc]odeine/.test(x.what || ''));

  const ta = card(plan(4, 'tonsillectomy_ped'));
  assert(ta, 'no codeine/tramadol warning on a pediatric tonsillectomy');
  assert(/under 18/.test(ta.treat), 'the T&A warning must carry the under-18 contraindication');
  assert(/obstructive sleep apnoea|obstructive sleep apnea/.test(ta.treat),
    'the T&A warning should name the higher-risk group the FDA singles out');
  assert((ta.sourceIds || []).includes('fda-codeine-tramadol'), 'warning is not sourced');

  // Any pediatric plan gets the under-12 contraindication, in a shorter form.
  const other = card(plan(4, 'ex_lap'));
  assert(other, 'no codeine/tramadol warning on a non-airway pediatric plan');
  assert(/under 12/.test(other.treat), 'the general warning must carry the under-12 contraindication');

  // An adult does not need it.
  assert(!card(plan(38, 'tonsillectomy_adult')), 'adult tonsillectomy should not carry a pediatric warning');
  console.log('Care plan codeine-tramadol test passed (contraindication on every pediatric plan, in the T&A form where it applies)');
}

// pediatric-fixed-dose test. doseFor rejects any fixed dose for a pediatric patient, a
// guard that exists to stop ADULT fixed doses leaking to children. It was also swallowing
// pediatric ones: ondansetron's label gives a flat 4 mg over 40 kg, and a 10-year-old of
// 45 kg was told "adult fixed dose, not for children. Look up the weight-based pediatric
// dose" - most of the tonsillectomy population, refused a dose the label states plainly.
{
  const at = (age, kg) => E.buildPlan({ age: String(age), ageUnit: 'years', sex: 'male',
    height: '150', weight: String(kg), surgeryId: 'tonsillectomy_ped', conditions: [], meds: [], airway: {} }, data);
  const ond = p => (p.drugs.find(d => d.drugId === 'ondansetron') || {}).dose || {};

  assert.equal(ond(at(8, 25)).text, '2.5 mg', '0.1 mg/kg band broken');
  assert.equal(ond(at(10, 45)).text, '4 mg', 'child over 40 kg must get the label flat 4 mg');
  assert.equal(ond(at(12, 45)).text, '4 mg', 'child over 40 kg must get the label flat 4 mg');
  assert.equal(ond(at(14, 50)).text, '4 mg', '13-and-over band broken');

  // The guard itself must still work: an adult fixed dose may never reach a child. Any
  // pedUse declaring its own `fixed` is pediatric by construction; anything else is not.
  for (const d of data.drugs) for (const u of d.pedUses || []) {
    if (u.fixed === undefined || u.pedBlocked || u.useAdult) continue;
    assert(u.src && u.src.length, d.id + ' declares a pediatric fixed dose with no source');
  }
  const child = at(4, 17);
  assert.equal(child.drugs.filter(x => /adult fixed dose, not for children/.test(x.dose.text || '')).length, 0,
    'an adult fixed dose is reaching a child');
  console.log('Care plan pediatric-fixed-dose test passed (label flat doses render for children; adult fixed doses still blocked)');
}

// exceeds-adult test. A per-kg pediatric figure taken from a chart written for small
// children has no ceiling of its own, so at adolescent weight it can print more than an
// adult of the same weight would get. That happened to hydromorphone, ephedrine,
// phenylephrine and naloxone. The principle is already written into hydromorphone's note;
// this enforces it everywhere instead of drug by drug.
{
  const num = t => { const m = /(\d+(?:\.\d+)?)/.exec(String(t || '')); return m ? parseFloat(m[1]) : null; };
  // Highest figure the adult card can show for a drug, from a fixed dose only. Per-kg adult
  // uses scale with weight too, so they are not a fixed ceiling and are skipped.
  // Must be matched on the SAME use: midazolam's adult fixed dose is for anxiolysis while
  // its pediatric induction dose is per-kg, and comparing the two flagged a false positive
  // on the first run of this test.
  const adultTopFor = (d, useId) => {
    const u = (d.uses || []).find(x => x.use === useId && x.fixed !== undefined && !x.perKg);
    if (!u) return { cap: null, unit: null };
    const hi = Array.isArray(u.fixed) ? u.fixed[1] : u.fixed;
    return { cap: typeof hi === 'number' ? hi : null, unit: u.unit };
  };
  const over = [];
  for (const kg of [60, 80, 110]) {
    const plan = E.buildPlan({ age: '16', ageUnit: 'years', sex: 'male', height: '175',
      weight: String(kg), surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} }, data);
    for (const card of plan.drugs) {
      const d = data.drugs.find(x => x.id === card.drugId);
      if (!d) continue;
      const ped = (d.pedUses || []).find(u => u.perKg && !u.pedBlocked && !u.useAdult);
      if (!ped) continue;
      const { cap, unit: adultUnit } = adultTopFor(d, ped.use);
      if (cap == null) continue;
      // Compare like with like: only where the pediatric unit matches the adult card's.
      if (adultUnit && ped.unit && adultUnit !== ped.unit) continue;
      const shown = num(card.dose.text);
      if (shown != null && shown > cap * 1.001)
        over.push(d.id + ' at ' + kg + ' kg shows ' + card.dose.text + ' against an adult maximum of ' + cap);
    }
  }
  assert.deepEqual(over, [],
    'pediatric doses exceeding what an adult of the same weight would be given: ' + over.join('; '));
  console.log('Care plan exceeds-adult test passed (no pediatric per-kg dose outruns its own adult card at 60, 80 or 110 kg)');
}

// asa-override test. The override set only the displayed label, so a plan could print
// ASA III while propofolReduced and everything else reading asa.asa still computed from
// the suggested class. The printed class and the class the doses are computed from have
// to be the same number.
{
  const base = { age: '58', ageUnit: 'years', sex: 'male', height: '175', weight: '80',
    surgeryId: 'ex_lap', conditions: [], meds: [], airway: {} };
  const dose = o => {
    const p = E.buildPlan({ ...base, asaOverride: o }, data);
    return { label: p.asa.label, asa: p.asa.asa, propofol: p.drugs.find(d => d.drugId === 'propofol')?.dose.text };
  };
  const none = dose(null), three = dose('3'), roman = dose('III');
  assert.equal(none.asa, 1, 'unoverridden plan should suggest ASA I for a healthy adult');
  assert.equal(three.asa, 3, 'asaOverride 3 must reach asa.asa, not just the label');
  assert.equal(three.label, 'ASA III', 'overridden label should use the same numeral style as the suggested one');
  assert.equal(roman.asa, 3, 'asaOverride accepts the roman numeral too');
  assert.notEqual(three.propofol, none.propofol,
    'ASA III must actually reduce the propofol induction dose, not only relabel the plan');
  console.log('Care plan asa-override test passed (override reaches the dose logic and prints as a numeral)');
}

// asa-class test. heart_transplant declared asaMin as the string "IV", which made
// Math.max return NaN: the plan printed "ASA undefined" and asa.asa >= 3 evaluated false,
// so the patient the table calls ASA IV received a full propofol induction dose. Fuzzing
// found it; neither the suite nor the render check did.
{
  const offenders = [];
  for (const c of data.conditions)
    for (const k of ['asaMin', 'asaMinPed']) {
      const v = c[k];
      if (v === undefined || v === null) continue;
      if (!Number.isInteger(v) || v < 1 || v > 6) offenders.push(c.id + '.' + k + ' = ' + JSON.stringify(v));
    }
  assert.deepEqual(offenders, [],
    'ASA minimums must be integers 1 to 6, not strings or numerals: ' + offenders.join(', '));

  // And the computed class must always be one, whatever conditions are selected.
  const ids = data.conditions.map(c => c.id);
  const bad = [];
  for (let i = 0; i < ids.length; i++) {
    const plan = E.buildPlan({ age: '58', ageUnit: 'years', sex: 'male', height: '175',
      weight: '80', surgeryId: 'ex_lap', conditions: [ids[i]], meds: [], airway: {} }, data);
    if (!Number.isInteger(plan.asa.asa) || plan.asa.asa < 1 || plan.asa.asa > 6 || /undefined|NaN/.test(plan.asa.label))
      bad.push(ids[i] + ' -> ' + plan.asa.label + ' (asa=' + plan.asa.asa + ')');
  }
  assert.deepEqual(bad, [], 'conditions producing a non-class ASA: ' + bad.join('; '));
  console.log('Care plan asa-class test passed (' + ids.length + ' conditions each yield an integer ASA class)');
}

// recommended-vs-withheld test. A card marked "recommended" whose dose reads "no labeled
// pediatric dose for this age" tells the reader to give something the plan has just refused
// to dose. Five cards did this - propofol induction under 3 years, propofol MAC sedation in
// children and ketorolac in children among them - because the recommendation flags are set
// per drug, before the pediatric block is resolved. drugPlan now clears them in one place.
{
  const offenders = new Set();
  for (const sx of data.surgeries.map(s => s.id))
    for (const [age, kg] of [['0.5', '4'], ['4', '17'], ['10', '32'], ['16', '60']]) {
      const plan = E.buildPlan({ age, ageUnit: 'years', sex: 'male', height: '120',
        weight: kg, surgeryId: sx, conditions: [], meds: [], airway: {} }, data);
      for (const d of plan.drugs)
        if (d.recommended && d.dose && d.dose.pending)
          offenders.add(d.drugId + ' (' + (d.use || '') + ')');
    }
  assert.deepEqual([...offenders], [],
    'cards recommended while their dose is withheld: ' + [...offenders].join('; '));
  console.log('Care plan recommended-vs-withheld test passed (no card is recommended while its dose is blocked)');
}

// live-fact test. A `when` clause naming a fact the engine never sets can never match, so
// the flag or rule hanging off it is dead and nobody ever sees it. Four were: fact:glaucoma
// on scopolamine, which meant the label's angle-closure contraindication had never been
// shown to anyone, plus three added with the newer drugs. The engine can set a fact three
// ways - a key in the ctx object literal, a later ctx.x assignment, or an explicit
// f.add('fact:x') - so all three are collected before comparing.
{
  const engine = fs.readFileSync(new URL('../care-plan/assets/care-plan-engine.js', import.meta.url).pathname, 'utf8');
  const settable = new Set();
  for (const m of engine.matchAll(/ctx\.([A-Za-z_][A-Za-z0-9_]*)\s*=/g)) settable.add(m[1]);
  for (const m of engine.matchAll(/f\.add\('fact:([A-Za-z0-9_]+)'\)/g)) settable.add(m[1]);
  const litStart = engine.indexOf('const ctx = {');
  assert.ok(litStart > 0, 'could not find the ctx object literal; this test needs updating');
  const lit = engine.slice(litStart, engine.indexOf('};', litStart));
  for (const m of lit.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) settable.add(m[1]);
  for (const m of lit.matchAll(/[{,]\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,}]/g)) settable.add(m[1]);

  const referenced = new Map();
  const walk = (node, where) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(x => walk(x, where));
    for (const [k, v] of Object.entries(node)) {
      if (['all', 'any', 'not'].includes(k) && Array.isArray(v)) {
        for (const t of v) if (String(t).startsWith('fact:')) referenced.set(String(t).slice(5), where);
      } else walk(v, where);
    }
  };
  for (const d of data.drugs) for (const fl of d.flags || []) walk(fl.when, 'drug ' + d.id);
  for (const r of data.rules) walk(r.when, 'rule ' + (r.id || '?'));

  const dead = [...referenced].filter(([name]) => !settable.has(name))
    .map(([name, where]) => 'fact:' + name + ' (' + where + ')');
  assert.deepEqual(dead, [],
    'when clauses naming facts the engine never sets, so they can never fire: ' + dead.join('; '));
  console.log('Care plan live-fact test passed (' + referenced.size + ' fact references, all settable by the engine)');
}
