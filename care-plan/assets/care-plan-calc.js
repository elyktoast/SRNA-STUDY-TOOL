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

  // Estimated blood volume, mL/kg. First release is adults only.
  function ebvPerKg(sex) { return sex === 'male' ? 70 : 65; }

  function allowableBloodLoss(ebvMl, hgbStart, hgbTarget) {
    if (!ebvMl || !hgbStart || hgbTarget == null || hgbStart <= hgbTarget) return null;
    return ebvMl * (hgbStart - hgbTarget) / hgbStart;
  }

  // Simplified Apfel score (0-4)
  function apfel({ female, nonsmoker, ponvOrMotion, postopOpioids }) {
    return [female, nonsmoker, ponvOrMotion, postopOpioids].filter(Boolean).length;
  }
  const apfelRisk = s => [10, 20, 40, 60, 80][s] ?? null; // approximate % PONV risk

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
    allowableBloodLoss, apfel, apfelRisk, stopBang, rcri, hoursSince, npoStatus, ventSettings
  };
});
