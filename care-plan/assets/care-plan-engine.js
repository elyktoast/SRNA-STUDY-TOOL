/* Care plan generator: turns form input + data files into a plan object.
   No DOM access. Cutoffs the tool chose itself carry the 'tool-cutoff' source id. */
(function (root, factory) {
  const api = factory(root.CarePlanCalc || (typeof require === 'function' ? require('./care-plan-calc.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CarePlanEngine = api;
})(typeof self !== 'undefined' ? self : this, function (C) {
  'use strict';

  const r1 = x => C.round(x, 1), r0 = x => C.round(x, 0);

  function facts(input, data, ctx) {
    const f = new Set();
    const condById = Object.fromEntries(data.conditions.map(c => [c.id, c]));
    for (const id of input.conditions || []) {
      f.add('cond:' + id);
      for (const t of condById[id]?.tags || []) f.add('tag:' + t);
    }
    for (const id of input.meds || []) f.add('med:' + id);
    for (const [k, v] of Object.entries(ctx)) if (v === true) f.add('fact:' + k);
    return f;
  }

  function test(when, f) {
    if (!when) return false;
    if (when.all && !when.all.every(x => f.has(x))) return false;
    if (when.any && !when.any.some(x => f.has(x))) return false;
    if (when.not && when.not.some(x => f.has(x))) return false;
    return true;
  }

  function asaSuggest(input, data, b) {
    const reasons = [];
    const condById = Object.fromEntries(data.conditions.map(c => [c.id, c]));
    for (const id of input.conditions || []) {
      const c = condById[id];
      if (c && c.asaMin) reasons.push({ asa: c.asaMin, why: c.asaReason, src: 'asa-ps' });
    }
    if (b != null && b >= 40) reasons.push({ asa: 3, why: 'BMI 40 or more', src: 'asa-ps' });
    else if (b != null && b > 30) reasons.push({ asa: 2, why: 'Obesity (BMI 30 to 40)', src: 'asa-ps' });
    const ef = C.num(input.ef);
    if ((input.conditions || []).includes('chf') && ef != null) {
      if (ef < 30) reasons.push({ asa: 4, why: 'Severe reduction of EF (tool uses EF under 30%)', src: 'tool-cutoff' });
      else if (ef < 50) reasons.push({ asa: 3, why: 'Moderate reduction of EF (tool uses EF 30 to 49%)', src: 'tool-cutoff' });
    }
    const asa = reasons.reduce((m, x) => Math.max(m, x.asa), 1);
    reasons.sort((a, b) => b.asa - a.asa);
    return { asa, emergency: !!input.emergency, label: 'ASA ' + ['', 'I', 'II', 'III', 'IV', 'V', 'VI'][asa] + (input.emergency ? 'E' : ''), reasons };
  }

  function airwayScore(input, ctx) {
    const a = input.airway || {}, n = C.num;
    const mall = n(a.mallampati), tmd = n(a.tmd), mouth = n(a.mouth), neckCirc = n(a.neckCirc), age = n(input.age);
    const obese = ctx.bmi != null && ctx.bmi >= 30;
    const neckLimited = a.neckRom === 'limited' || !!a.cspine;
    const lemon = {
      'Look: prior airway surgery, radiation or mass': !!(a.priorNeckSurgery || a.radiation || a.mass),
      'Evaluate 3-3-2: mouth under 3 cm or TMD under 6 cm': (mouth != null && mouth < 3) || (tmd != null && tmd < 6),
      'Mallampati 3 or 4': mall != null && mall >= 3,
      'Obstruction or obesity': obese || ctx.osa || !!a.mass,
      'Neck mobility limited': neckLimited
    };
    const moans = {
      'Mask seal (beard)': !!a.beard,
      'Obesity or obstruction': obese || ctx.osa,
      'Age over 55': age != null && age > 55,
      'No teeth': !!a.edentulous,
      'Snoring or stiff lungs': ctx.snoring || ctx.stiffLungs
    };
    const rods = {
      'Restricted mouth opening': mouth != null && mouth < 3,
      'Obstruction (mass)': !!a.mass,
      'Distorted airway (surgery or radiation)': !!(a.priorNeckSurgery || a.radiation),
      'Stiff lungs': ctx.stiffLungs
    };
    const smart = {
      'Prior neck surgery': !!a.priorNeckSurgery,
      'Mass or tumor': !!a.mass,
      'Access or anatomy (obesity, neck limited)': obese || neckLimited,
      'Radiation': !!a.radiation
    };
    const count = o => Object.values(o).filter(Boolean).length;
    const L = count(lemon), M = count(moans);
    const ulbt3 = C.num(a.ulbt) === 3;
    let level = 'low';
    if (ctx.difficultAirway || L >= 3 || (L >= 2 && M >= 3) || ulbt3) level = 'high';
    else if (L >= 1 || M >= 2 || (neckCirc != null && neckCirc > 40)) level = 'moderate';
    const hits = o => Object.entries(o).filter(([, v]) => v).map(([k]) => k);
    return {
      level, lemon: L, moans: M, rods: count(rods), smart: count(smart),
      findings: { LEMON: hits(lemon), MOANS: hits(moans), RODS: hits(rods), SMART: hits(smart) },
      note: 'Risk level is a teaching heuristic built from the four predictor sets (tool cutoff).',
      sourceIds: ['asa-difficult-airway', 'tool-cutoff']
    };
  }

  function technique(input, ctx, surgery) {
    const tags = new Set(surgery?.tags || []);
    const dur = C.num(input.durationMin) ?? surgery?.durationMin ?? null;
    const lap = input.laparoscopic === 'yes' ? true : input.laparoscopic === 'no' ? false : !!surgery?.laparoscopic;
    const prone = tags.has('prone') || /prone/i.test(input.position || '');
    const options = [];
    const add = (id, label, why, src) => options.push({ id, label, why, sourceIds: src });

    if (input.regionalPreferred && tags.has('extremity') && !ctx.aspirationRisk)
      add('regional', 'Regional or neuraxial, with sedation as needed', 'Extremity case and regional preferred; check antithrombotic timing first.', ['asra-anticoag']);
    if (ctx.aspirationRisk)
      add('ett_rsi', 'General with ETT, rapid sequence induction', 'Aspiration risk: ' + ctx.aspirationWhy.join(', ') + '.', ['asa-fasting']);
    const ettWhy = [];
    if (prone) ettWhy.push('prone position');
    if (lap) ettWhy.push('laparoscopy');
    if (tags.has('airwayArea') || tags.has('sharedAirway') && !tags.has('superficial')) ettWhy.push('airway or head and neck surgery');
    if (tags.has('paralysis')) ettWhy.push('paralysis needed');
    if (dur != null && dur > 180) ettWhy.push('expected duration over 3 h');
    if (ctx.bmi40) ettWhy.push('BMI 40 or more');
    if (ctx.airwayHigh) ettWhy.push('high predicted airway difficulty');
    if (ettWhy.length) add('ett', 'General with ETT', ettWhy.join(', ') + '.', ['tool-cutoff']);
    if (tags.has('superficial') && !ctx.airwayHigh)
      add('mac', 'MAC (monitored anesthesia care)', 'Superficial or short procedure with an easy-to-reach airway; LMA or ETT as backup.', ['tool-cutoff']);
    if (!prone && !tags.has('paralysis') && (dur == null || dur <= 180) && !ctx.aspirationRisk)
      add('lma', 'General with LMA', 'Supine case without paralysis and expected under 3 h; needs low aspiration risk.', ['tool-cutoff']);
    add('ett_fallback', 'General with ETT', 'Always available as the backup plan.', []);

    const kind = o => (o.id.startsWith('ett') ? 'ett' : o.id);
    const seen = new Set(), list = options.filter(o => { const k = kind(o); if (seen.has(k)) return false; seen.add(k); return true; });
    const chosen = list[0];
    const backup = list.find(o => kind(o) !== kind(chosen) && o.id !== 'regional') ||
      { id: 'sga_rescue', label: 'Supraglottic airway as rescue', why: 'If intubation fails, follow the ASA difficult airway algorithm: SGA rescue, then front-of-neck access.', sourceIds: ['asa-difficult-airway'] };
    if (kind(chosen) === 'ett') { const lmaOpt = list.find(o => o.id === 'lma'); if (lmaOpt && backup === lmaOpt) backup.why = 'Option if the ETT reasons above do not apply. ' + lmaOpt.why; }
    return { chosen, backup, alternatives: list.filter(o => o !== chosen && o !== backup), durationMin: dur, laparoscopic: lap, prone };
  }

  function lmaSize(kg) {
    if (!kg) return null;
    if (kg < 50) return '3';
    if (kg < 70) return '4';
    if (kg <= 100) return '5';
    return '6';
  }

  function buildPlan(input, data, now = new Date()) {
    const m = C.toMetric(input);
    const sex = input.sex, age = C.num(input.age);
    const b = C.bmi(m.heightCm, m.weightKg);
    const ibwRaw = C.ibw(m.heightCm, sex);
    const weights = {
      tbw: m.weightKg, ibw: ibwRaw ?? m.weightKg, ibwNote: ibwRaw == null && m.weightKg ? 'Height under 60 in: actual weight used in place of IBW.' : null,
      lbw: C.lbw(m.weightKg, b, sex),
      adjBw: b != null && b >= 30 ? C.adjBw(ibwRaw, m.weightKg) : null
    };
    const conds = new Set(input.conditions || []), meds = new Set(input.meds || []);
    const condById = Object.fromEntries(data.conditions.map(c => [c.id, c]));
    const hasTag = t => [...conds].some(id => (condById[id]?.tags || []).includes(t));
    const surgery = data.surgeries.find(s => s.id === input.surgeryId) || null;

    const npoH = {
      clearHours: C.hoursSince(input.npoClear, now),
      lightHours: C.hoursSince(input.npoLight, now),
      fattyHours: C.hoursSince(input.npoFatty, now)
    };
    const npo = C.npoStatus(npoH);
    const glp1HighRisk = meds.has('glp1') && !!(input.glp1Escalation || input.glp1GiSymptoms);
    const aspirationWhy = [];
    for (const id of conds) if ((condById[id]?.tags || []).includes('aspiration')) aspirationWhy.push(condById[id].label);
    if (glp1HighRisk) aspirationWhy.push('GLP-1 agonist with higher-risk features');
    if (npo.met === false) aspirationWhy.push('fasting minimums not met');
    if (input.emergency) aspirationWhy.push('emergency case');

    const sb = C.stopBang({
      snoring: hasTag('snoring'), tired: hasTag('tired'), observed: hasTag('observed'), pressure: hasTag('htn'),
      bmiOver35: b != null && b > 35, ageOver50: age != null && age > 50,
      neckOver40: C.num(input.airway?.neckCirc) != null && C.num(input.airway.neckCirc) > 40, male: sex === 'male'
    });

    const ctx = {
      bmi: b, bmi40: b != null && b >= 40, osa: hasTag('osa'), snoring: hasTag('snoring'), stiffLungs: hasTag('stiffLungs'),
      difficultAirway: hasTag('difficultAirway'), emergency: !!input.emergency,
      npoNotMet: npo.met === false, glp1HighRisk, aspirationRisk: aspirationWhy.length > 0, aspirationWhy,
      stopBangHigh: sb.risk === 'high', kHigh: C.num(input.labK) != null && C.num(input.labK) > 5.5
    };
    const airway = airwayScore(input, ctx);
    ctx.airwayHigh = airway.level === 'high';
    ctx.airwayModerate = airway.level === 'moderate';

    const asa = asaSuggest(input, data, b);
    if (input.asaOverride) {
      asa.overridden = true;
      asa.label = 'ASA ' + input.asaOverride + (input.emergency ? 'E' : '');
    }
    const tech = technique(input, ctx, surgery);

    const f = facts(input, data, ctx);
    const srcById = Object.fromEntries(data.sources.map(s => [s.id, s]));
    const flags = data.rules.filter(rule => test(rule.when, f)).map(rule => ({
      id: rule.id, level: rule.then.level, text: rule.then.text, sourceIds: rule.sourceIds,
      pending: !rule.sourceIds.length || rule.sourceIds.every(id => srcById[id]?.tier >= 3 && !srcById[id]?.lastChecked)
    }));
    const order = { avoid: 0, caution: 1, consider: 2 };
    flags.sort((a, b2) => order[a.level] - order[b2.level]);

    const usesGeneral = ['ett', 'ett_rsi', 'lma', 'ett_fallback'].includes(tech.chosen.id);
    const usesEtt = ['ett', 'ett_rsi', 'ett_fallback'].includes(tech.chosen.id);
    const paralysis = usesEtt;
    const vent = usesGeneral ? C.ventSettings(weights.ibw) : null;

    const maint = C.maintenanceRate(m.weightKg);
    const lastIntake = [npoH.clearHours, npoH.lightHours, npoH.fattyHours].filter(v => v != null);
    const npoHours = lastIntake.length ? Math.min(...lastIntake) : null;
    const ebv = m.weightKg ? m.weightKg * C.ebvPerKg(sex) : null;
    const hgbTarget = C.num(input.hgbTarget) ?? 7;
    const abl = C.allowableBloodLoss(ebv, C.num(input.labHgb), hgbTarget);

    const apfelScore = C.apfel({ female: sex === 'female', nonsmoker: !conds.has('smoker'), ponvOrMotion: hasTag('ponv'), postopOpioids: !!input.postopOpioids });
    const rcriScore = C.rcri({
      highRiskSurgery: !!surgery?.rcriHighRisk, ihd: hasTag('ihd'), chf: conds.has('chf'), cvd: hasTag('cvd'),
      insulinDm: conds.has('insulin') || meds.has('insulin_med'), creatinineOver2: C.num(input.labCr) != null && C.num(input.labCr) > 2
    });

    const monitors = [
      { text: 'Pulse oximetry, ECG, blood pressure at least every 5 min, temperature', sourceIds: ['asa-monitoring'] },
      { text: usesGeneral ? 'Continual end-tidal CO2, oxygen analyzer, circuit disconnect alarm' : 'End-tidal CO2 for moderate or deep sedation', sourceIds: ['asa-monitoring'] }
    ];
    if (paralysis) monitors.push({ text: 'Quantitative train-of-four at the adductor pollicis', sourceIds: ['asa-nmb'] });
    const efNum = C.num(input.ef);
    if (conds.has('severe_valve') || (conds.has('chf') && efNum != null && efNum < 30) || conds.has('pulm_htn') || surgery?.ebl === 'large')
      monitors.push({ text: 'Consider arterial line: ' + [conds.has('severe_valve') && 'severe valve disease', conds.has('chf') && efNum < 30 && 'EF under 30%', conds.has('pulm_htn') && 'pulmonary hypertension', surgery?.ebl === 'large' && 'large expected blood loss'].filter(Boolean).join(', '), sourceIds: ['tool-cutoff'] });
    if (surgery?.tags?.includes('beachChair')) monitors.push({ text: 'Consider cerebral oximetry; measure BP at head level in beach chair', sourceIds: ['tool-cutoff'] });

    const airwayPlan = [];
    if (usesEtt) {
      airwayPlan.push(sex === 'female' ? 'ETT 7.0 to 7.5, depth about 21 cm at the teeth' : 'ETT 7.5 to 8.0, depth about 23 cm at the teeth');
      airwayPlan.push(airway.level === 'low' ? 'Mac 3 or Miller 2; video laryngoscope available' : 'Video laryngoscope first; bougie in the room');
    }
    if (tech.chosen.id === 'lma' || tech.backup?.id === 'lma') airwayPlan.push('LMA size ' + (lmaSize(m.weightKg) || '?') + ' by weight');
    if (airway.level === 'high') airwayPlan.push('Difficult airway cart in room; awake fiberoptic considered');
    if (ctx.bmi40 || ctx.osa) airwayPlan.push('Ramp to ear-to-sternal-notch line; preoxygenate to EtO2 about 90%; nasal cannula for apneic oxygenation');

    const emergence = [];
    if (paralysis) emergence.push({ text: 'Confirm quantitative TOF ratio 0.9 or more before extubation; sugammadex preferred over neostigmine for rocuronium block', sourceIds: ['asa-nmb'] });
    emergence.push({ text: 'Extubation criteria: following commands, adequate tidal volume, regular breathing, stable vitals', sourceIds: ['core-texts'] });
    emergence.push(ctx.aspirationRisk || ctx.osa || airway.level !== 'low'
      ? { text: 'Extubate fully awake (aspiration risk, OSA or airway concern)', sourceIds: ['asa-osa', 'asa-fasting'] }
      : { text: 'Awake extubation by default; deep extubation only with preceptor plan', sourceIds: ['tool-cutoff'] });

    const pacu = [
      { text: 'PONV: Apfel ' + apfelScore + ' of 4 (about ' + C.apfelRisk(apfelScore) + '% risk). Give at least two prophylactic interventions for any risk level; add more as risk rises', sourceIds: ['ponv-5'] },
      { text: 'Pain: multimodal, opioid-sparing plan', sourceIds: ['ponv-5'] }
    ];
    if (ctx.osa || sb.risk === 'high') pacu.push({ text: 'OSA: home CPAP in PACU, head-up, continuous pulse oximetry', sourceIds: ['asa-osa'] });

    const complications = [];
    const addC = (what, treat, src) => complications.push({ what, treat, sourceIds: src });
    if (ctx.aspirationRisk) addC('Aspiration', 'Head down, suction, secure airway, 100% O2; bronchoscopy if particulate', ['core-texts']);
    if (ctx.bmi40 || ctx.osa) addC('Fast desaturation at induction', 'Ramp, preoxygenate, apneic oxygenation, early airway adjunct', ['core-texts']);
    if (airway.level !== 'low') addC('Difficult intubation or ventilation', 'Call for help early, limit attempts, SGA rescue, front-of-neck access per algorithm', ['asa-difficult-airway']);
    if (hasTag('stiffLungs')) addC('Bronchospasm', 'Deepen anesthetic, 100% O2, inhaled beta-2 agonist; epinephrine if severe', ['core-texts']);
    if ((age != null && age >= 65) || conds.has('severe_valve') || (efNum != null && efNum < 40)) addC('Hypotension after induction', 'Titrate induction dose, fluids as indicated, phenylephrine or ephedrine', ['core-texts']);
    if (apfelScore >= 3) addC('PONV', 'Rescue with an antiemetic from a different class than prophylaxis', ['ponv-5']);
    if (paralysis) addC('Residual neuromuscular blockade', 'Quantitative TOF before extubation; reverse fully', ['asa-nmb']);
    if (tech.chosen.id === 'lma') addC('Laryngospasm', 'Remove stimulus, 100% O2 with CPAP, deepen with propofol; succinylcholine if it persists', ['core-texts']);

    const medGuidance = data.medClasses.filter(mc => meds.has(mc.id)).map(mc => ({ label: mc.label, guidance: mc.guidance, sourceIds: mc.sourceIds }));

    const topIssues = [];
    if (ctx.aspirationRisk) topIssues.push('aspiration risk');
    if (airway.level !== 'low') topIssues.push(airway.level + ' airway risk');
    if (ctx.osa || sb.risk === 'high') topIssues.push(ctx.osa ? 'OSA' : 'high STOP-BANG');
    if (ctx.bmi40) topIssues.push('BMI ' + r1(b));
    topIssues.push(...asa.reasons.filter(x => x.asa >= 3).map(x => x.why));
    if (!topIssues.length && asa.reasons[0]) topIssues.push(asa.reasons[0].why);
    const sexLetter = sex === 'male' ? 'M' : sex === 'female' ? 'F' : '';
    const summary = [age != null ? age + sexLetter : sexLetter, surgery ? (surgery.id === 'other' ? (input.surgeryOther || 'other procedure') : surgery.label) : 'procedure not set', asa.label]
      .filter(Boolean).join(', ') + (topIssues.length ? '. Key issues: ' + [...new Set(topIssues)].slice(0, 3).join('; ') + '.' : '.');

    return {
      summary, asa, airway, technique: tech, flags, surgery,
      calc: {
        heightCm: r1(m.heightCm), weightKg: r1(m.weightKg), bmi: r1(b), bmiClass: C.bmiClass(b),
        ibw: r1(weights.ibw), ibwNote: weights.ibwNote, lbw: r1(weights.lbw), adjBw: r1(weights.adjBw),
        vent, maint: r0(maint), npoHours: r1(npoHours), deficit: maint && npoHours != null ? r0(maint * npoHours) : null,
        ebv: r0(ebv), abl: r0(abl), hgbTarget, apfel: apfelScore, apfelRisk: C.apfelRisk(apfelScore), stopBang: sb, rcri: rcriScore
      },
      npo, monitors, airwayPlan, emergence, pacu, complications, medGuidance,
      usesGeneral, paralysis,
      adultOnly: age != null && age < 18
    };
  }

  return { buildPlan, asaSuggest, airwayScore, technique, test, lmaSize };
});
