// Care plan generator: calculation, engine and data-file checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../care-plan/assets/care-plan-calc.js');
const E = require('../care-plan/assets/care-plan-engine.js');
const j = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url)));
const sources = j('sources.json').sources, conds = j('conditions.json'), rules = j('rules.json').rules;
const data = { conditions: conds.conditions, systems: conds.systems, surgeries: j('surgeries.json').surgeries, rules, sources, medClasses: j('med-classes.json').medClasses, drugs: j('drugs.json').drugs };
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
t('Engine: under 18 is blocked in this release', () => {
  assert.equal(E.buildPlan({ ...base, age: 16 }, data).adultOnly, true);
});
t('Data: every sourceId resolves', () => {
  const ids = new Set(sources.map(s => s.id));
  const used = [...conds.conditions.flatMap(c => c.sourceIds), ...rules.flatMap(r => r.sourceIds), ...data.medClasses.flatMap(m => m.sourceIds)];
  for (const id of used) assert.ok(ids.has(id), 'unknown source ' + id);
});
t('Data: med guidance always cites a source', () => {
  for (const m of data.medClasses) if (m.guidance) assert.ok(m.sourceIds.length, m.id + ' guidance has no source');
});
t('Data: tier 1 and 2 sources have a URL and check date', () => {
  for (const s of sources) if (s.tier === 1 || s.tier === 2) assert.ok(s.url && s.lastChecked, s.id);
});
t('Data: condition ids are unique', () => {
  const ids = conds.conditions.map(c => c.id); assert.equal(new Set(ids).size, ids.length);
});

console.log('Care plan tests passed: ' + n);
