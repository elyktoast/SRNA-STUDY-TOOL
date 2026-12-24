/* Care plan generator: pure calculations. No DOM access, so Node tests can load it.
   Every cutoff the tool chooses itself (not taken from a guideline) is marked TOOL CUTOFF. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CarePlanCalc = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const round = (x, d = 1) => (x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
  const num = v => (v === '' || v == null || !isFinite(+v) ? null : +v);

  function toMetric({ height, heightUnit = 'cm', weight, weightUnit = 'kg' }) {
    const h = num(height), w = num(weight);
    return {
      heightCm: h == null ? null : heightUnit === 'in' ? h * 2.54 : h,
      weightKg: w == null ? null : weightUnit === 'lb' ? w * 0.45359237 : w
    };
  }

  function bmi(heightCm, weightKg) {
    if (!heightCm || !weightKg) return null;
    const m = heightCm / 100;
    return weightKg / (m * m);
  }

  // WHO adult BMI classes
  function bmiClass(b) {
    if (b == null) return null;
    if (b < 18.5) return 'Underweight';
    if (b < 25) return 'Normal weight';
    if (b < 30) return 'Overweight';
    if (b < 35) return 'Obese class I';
    if (b < 40) return 'Obese class II';
    return 'Obese class III';
  }

  // Devine: men 50 kg, women 45.5 kg, + 2.3 kg per inch over 60 in.
  function ibw(heightCm, sex) {
    if (!heightCm || !sex) return null;
    const inches = heightCm / 2.54;
    if (inches < 60) return null; // formula not valid under 60 in; caller falls back to actual weight
    return (sex === 'male' ? 50 : 45.5) + 2.3 * (inches - 60);
  }

  // Janmahasatian lean body weight
  function lbw(weightKg, b, sex) {
    if (!weightKg || !b || !sex) return null;
    return sex === 'male'
      ? (9270 * weightKg) / (6680 + 216 * b)
      : (9270 * weightKg) / (8780 + 244 * b);
  }

  function adjBw(ibwKg, weightKg) {
    if (!ibwKg || !weightKg) return null;
    return ibwKg + 0.4 * (weightKg - ibwKg);
  }

  // 4-2-1 rule, mL/h
  function maintenanceRate(weightKg) {
    if (!weightKg) return null;
    const w = weightKg;
    return 4 * Math.min(w, 10) + 2 * Math.max(Math.min(w - 10, 10), 0) + 1 * Math.max(w - 20, 0);
  }

  // Estimated blood volume, mL/kg, for adults and adolescents. Children are handled by
  // pedEbvPerKg below, which the engine prefers whenever an age under 18 is known.
  function ebvPerKg(sex) { return sex === 'male' ? 70 : 65; }


  // ---- Pediatrics ----
  // Age in years, may be fractional for infants (3 months = 0.25).
  function isPed(ageYears) { return ageYears != null && ageYears < 18; }

  // Cuffed: Duracher (age/4 + 3.5) for over 1 year. Uncuffed: Cole (age/4 + 4).
  // Under 1 year the formulas do not apply; fixed sizes are used instead.
  function pedEtt(ageYears, weightKg) {
    if (ageYears == null || ageYears >= 12) return null;
    const round5 = x => Math.round(x * 2) / 2;
    let cuffed, uncuffed, note = null;
    if (ageYears < 1) {
      cuffed = (weightKg != null && weightKg > 3.5) ? 3.0 : 3.0;
      uncuffed = 3.5;
      note = 'Under 1 year the age formulas do not apply: a 3.0 cuffed tube suits infants over 3.5 kg, and 3.5 uncuffed is the usual choice up to 1 year. Preterm and newborn sizes are smaller.';
    } else {
      cuffed = round5(ageYears / 4 + 3.5);
      uncuffed = round5(ageYears / 4 + 4);
    }
    return { cuffed, uncuffed, depthCm: Math.round(cuffed * 3 * 10) / 10, note };
  }

  function pedLmaSize(kg) {
    if (!kg) return null;
    if (kg < 5) return '1';
    if (kg < 10) return '1.5';
    if (kg < 20) return '2';
    if (kg < 30) return '2.5';
    return '3';
  }

  // PALS reference ranges (awake heart rate, respiratory rate, systolic).
  const PED_VITALS = [
    { max: 0.0767, label: 'Neonate (under 28 days)', hr: '100 to 205', rr: '30 to 53', sbp: '67 to 84', low: 'under 60' },
    { max: 1, label: 'Infant (1 to 12 months)', hr: '100 to 190', rr: '30 to 53', sbp: '72 to 104', low: 'under 70' },
    { max: 3, label: 'Toddler (1 to 2 years)', hr: '98 to 140', rr: '22 to 37', sbp: '86 to 106', low: 'under 70 + (2 x age)' },
    { max: 6, label: 'Preschool (3 to 5 years)', hr: '80 to 120', rr: '20 to 28', sbp: '89 to 112', low: 'under 70 + (2 x age)' },
    { max: 12, label: 'School age (6 to 11 years)', hr: '75 to 118', rr: '18 to 25', sbp: '97 to 115', low: 'under 70 + (2 x age)' },
    { max: 16, label: 'Adolescent (12 to 15 years)', hr: '60 to 100', rr: '12 to 20', sbp: '110 to 131', low: 'under 90' }
  ];
  function pedVitals(ageYears) {
    if (ageYears == null || ageYears >= 16) return null;
    return PED_VITALS.find(v => ageYears < v.max) || null;
  }

  // Estimated blood volume per kg falls with age.
  // Stoelting Table 31.4: term neonate 80-90, infants 75-80, children over 1 year 70-75. Barash
  // gives 85-90 / 75-80 / 70-75 and Miller runs higher still for preterm, so these sit inside
  // every one of the three. Over 12 this returns null and the adult figure is used instead.
  function pedEbvPerKg(ageYears) {
    if (ageYears == null) return null;
    if (ageYears < 0.0767) return 85;
    if (ageYears < 1) return 80;
    if (ageYears < 12) return 75;
    return null;
  }


  // APLS 2011 age-based weight estimates. Planning figures only, never a dosing weight.
  function pedWeightEstimate(ageYears) {
    if (ageYears == null || ageYears >= 12) return null;
    if (ageYears < 1) return { kg: round(0.5 * (ageYears * 12) + 4, 1), formula: '(0.5 x age in months) + 4' };
    if (ageYears < 6) return { kg: round(2 * ageYears + 8, 1), formula: '(2 x age in years) + 8' };
    return { kg: round(3 * ageYears + 7, 1), formula: '(3 x age in years) + 7' };
  }

  function allowableBloodLoss(ebvMl, hgbStart, hgbTarget) {
    if (!ebvMl || !hgbStart || hgbTarget == null || hgbStart <= hgbTarget) return null;
    return ebvMl * (hgbStart - hgbTarget) / hgbStart;
  }

  // Simplified Apfel score (0-4)
  function apfel({ female, nonsmoker, ponvOrMotion, postopOpioids }) {
    return [female, nonsmoker, ponvOrMotion, postopOpioids].filter(Boolean).length;
  }
  const apfelRisk = s => [10, 20, 40, 60, 80][s] ?? null; // approximate % PONV risk

  // POVOC (Eberhart), 0-4: postoperative vomiting in children. Adult scores do not
  // transfer, because several Apfel items are not assessable or not applicable in a
  // child, smoking status most obviously. Each factor scores 1 point.
  function povoc({ ageOver3, surgeryOver30, strabismus, povHistory }) {
    return [ageOver3, surgeryOver30, strabismus, povHistory].filter(Boolean).length;
  }
  // Published risk of vomiting at 0 to 4 factors.
  const povocRisk = s => [9, 10, 30, 55, 70][s] ?? null;

  // STOP-BANG (0-8)
  function stopBang(x) {
    const items = [x.snoring, x.tired, x.observed, x.pressure, x.bmiOver35, x.ageOver50, x.neckOver40, x.male];
    const score = items.filter(Boolean).length;
    return { score, risk: score <= 2 ? 'low' : score <= 4 ? 'intermediate' : 'high' };
  }

  // Revised Cardiac Risk Index (0-6)
  function rcri(x) {
    return [x.highRiskSurgery, x.ihd, x.chf, x.cvd, x.insulinDm, x.creatinineOver2].filter(Boolean).length;
  }

  // Hours since a clock time given as "HH:MM" relative to a reference Date
  function hoursSince(hhmm, now) {
    if (!hhmm || !/^\d{1,2}:\d{2}$/.test(hhmm)) return null;
    const [h, m] = hhmm.split(':').map(Number);
    const t = new Date(now); t.setHours(h, m, 0, 0);
    let diff = (now - t) / 3600000;
    if (diff < 0) diff += 24; // assume the intake was the previous day
    return diff;
  }

  // ASA 2017 fasting minimums for healthy patients: clear liquids 2 h, light meal 6 h, fried/fatty meal 8 h
  function npoStatus({ clearHours, lightHours, fattyHours }) {
    const issues = [];
    if (clearHours != null && clearHours < 2) issues.push('clear liquids under 2 h ago');
    if (lightHours != null && lightHours < 6) issues.push('light meal under 6 h ago');
    if (fattyHours != null && fattyHours < 8) issues.push('fatty or fried meal under 8 h ago');
    const known = [clearHours, lightHours, fattyHours].some(v => v != null);
    return { met: known ? issues.length === 0 : null, issues };
  }

  function ventSettings(ibwKg) {
    if (!ibwKg) return null;
    return { tvLow: Math.round(ibwKg * 6), tvHigh: Math.round(ibwKg * 8) };
  }

  return {
    round, num, toMetric, bmi, bmiClass, ibw, lbw, adjBw, maintenanceRate, ebvPerKg,
    allowableBloodLoss, isPed, pedWeightEstimate, pedEtt, pedLmaSize, pedVitals, pedEbvPerKg, apfel, apfelRisk, povoc, povocRisk, stopBang, rcri, hoursSince, npoStatus, ventSettings
  };
});
