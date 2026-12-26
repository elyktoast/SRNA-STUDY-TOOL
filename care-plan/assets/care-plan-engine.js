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

  function asaSuggest(input, data, b, ageYears) {
    const reasons = [], notes = [];
    const ped = C.isPed(ageYears);
    const condById = Object.fromEntries(data.conditions.map(c => [c.id, c]));
    for (const id of input.conditions || []) {
      const c = condById[id];
      if (!c) continue;
      // Some conditions sit at a different class in the table's pediatric column than its adult one.
      if (ped && c.asaMinPed) reasons.push({ asa: c.asaMinPed, why: c.asaReasonPed || c.asaReason, src: 'asa-ps' });
      else if (c.asaMin) reasons.push({ asa: c.asaMin, why: c.asaReason, src: 'asa-ps' });
    }
    // The ASA table's BMI examples are in the ADULT column and are absolute values.
    // The pediatric column uses "abnormal BMI for age" and "morbid obesity" instead, which are
    // percentile judgements, so adult cutoffs must not be applied to a child.
    if (!ped) {
      if (b != null && b >= 40) reasons.push({ asa: 3, why: 'BMI 40 or more', src: 'asa-ps' });
      else if (b != null && b > 30) reasons.push({ asa: 2, why: 'Obesity (BMI 30 to 40)', src: 'asa-ps' });
    } else if (b != null) {
      notes.push('Pediatric ASA uses BMI percentile for age, not the adult BMI cutoffs: abnormal BMI for age is an ASA II example and morbid obesity an ASA III example. This tool does not calculate percentile, so judge that part yourself.');
    }
    // Full-term infants under 6 weeks are an ASA III pediatric example in their own right.
    if (ageYears != null && ageYears < (6 * 7) / 365 && !(input.conditions || []).includes('ex_premature')) {
      reasons.push({ asa: 3, why: 'Full term infant under 6 weeks of age', src: 'asa-ps' });
    }
    const ef = C.num(input.ef);
    if ((input.conditions || []).includes('chf') && ef != null) {
      if (ef < 30) reasons.push({ asa: 4, why: 'Severe reduction of EF (tool uses EF under 30%)', src: 'tool-cutoff' });
      else if (ef < 50) reasons.push({ asa: 3, why: 'Moderate reduction of EF (tool uses EF 30 to 49%)', src: 'tool-cutoff' });
    }
    // A single roman numeral in the condition table (heart_transplant carried "IV") made
    // Math.max return NaN, which printed "ASA undefined" and, worse, made asa.asa >= 3 false,
    // so a genuinely ASA IV patient got a full induction dose. Normalize, and drop anything
    // that still is not a class, rather than letting one bad value poison the whole plan.
    const asaNum = v => {
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const r = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6 }[String(v).toUpperCase()];
      if (r) return r;
      const n = parseInt(v, 10);
      return Number.isFinite(n) && n >= 1 && n <= 6 ? n : null;
    };
    for (const x of reasons) x.asa = asaNum(x.asa);
    for (let i = reasons.length - 1; i >= 0; i--) if (reasons[i].asa == null) reasons.splice(i, 1);
    const asa = reasons.reduce((m, x) => Math.max(m, x.asa), 1);
    reasons.sort((a, b) => b.asa - a.asa);
    return { asa, emergency: !!input.emergency, label: 'ASA ' + ['', 'I', 'II', 'III', 'IV', 'V', 'VI'][asa] + (input.emergency ? 'E' : ''), reasons, notes, ped };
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
      'No teeth': a.dentition === 'edentulous' || !!a.edentulous,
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
    const add = (id, label, why, src, page, pages) => options.push({ id, label, why, sourceIds: src, page, pages });

    // Neuraxial is the default for a cesarean, not a preference to be opted into; general
    // anesthesia is the fallback for an emergency or a failed or contraindicated block.
    if (tags.has('obstetric') && !input.emergency)
      add('neuraxial_ob', 'Spinal or epidural, with general anesthesia held in reserve', 'Neuraxial is the standard for a cesarean; general anesthesia is for a true emergency or when the block fails or is contraindicated. Keep left uterine displacement and treat her as a full stomach throughout.', ['asa-ob']);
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
    if (tags.has('ettRequired')) ettWhy.push(surgery?.ettWhy || 'this procedure needs a secured airway');
    if (ctx.bmi40) ettWhy.push('BMI 40 or more');
    if (ctx.airwayHigh) ettWhy.push('high predicted airway difficulty');
    if (ettWhy.length) add('ett', 'General with ETT', ettWhy.join(', ') + '.', ['tool-cutoff']);
    if (tags.has('superficial') && !tags.has('ettRequired') && !ctx.airwayHigh)
      add('mac', 'MAC (monitored anesthesia care)', 'Superficial or short procedure with an easy-to-reach airway. Oxygen by nasal cannula or simple face mask, or a nasal positive-pressure device if the airway is the worry; LMA or ETT as backup.', ['tool-cutoff']);
    if (!prone && !tags.has('paralysis') && !tags.has('ettRequired') && (dur == null || dur <= 180) && !ctx.aspirationRisk)
      add('lma', 'General with LMA', 'Supine case without paralysis and expected under 3 h; needs low aspiration risk.', ['tool-cutoff']);
    if (tags.has('neckField'))
      add('cervical_plexus', 'Cervical plexus block with the patient awake is a recognized alternative', 'Regional for carotid surgery has been used for over 50 years and many centers consider it the technique of choice, blocking C2 to C4 by superficial, intermediate, deep or combined cervical plexus block. Its advantage is a neurologic exam on an awake patient.', ['book-miller']);
    add('ett_fallback', 'General with ETT', 'Always available as the backup plan.', []);
    // Informational only: for these procedures neuraxial is equally standard, but the tool does not
    // pick it for you. Added last so it can never become the headline plan.
    if (!input.regionalPreferred && tags.has('turp') && !ctx.aspirationRisk)
      add('regional_option', 'Spinal is the technique of choice here', 'For a traditional monopolar TURP, spinal is considered the technique of choice: it relaxes the pelvic floor and perineum for the surgeon, and it keeps the patient awake, which is how absorption and bladder or capsular perforation get caught early. Spinal beats epidural here, being technically easier in an elderly patient and avoiding the patchy sacral block that can leave the prostate and bladder neck sensate. Keep the level low enough that a high block does not mask perforation pain. General is needed if the block is technically impossible, coagulation forbids it, or the patient refuses.', ['book-miller'], 8413);
    else if (!input.regionalPreferred && tags.has('primaryArthroplasty') && !ctx.aspirationRisk)
      add('regional_option', 'Neuraxial is the recommended technique here', 'For primary hip and knee arthroplasty the international consensus recommends neuraxial over general where there is no contraindication. Across 94 studies neuraxial carried lower odds of, or no difference in, virtually every complication category they looked at, the one exception being urinary retention, which is more common with neuraxial. An earlier review of 29 studies and 10 488 patients found it equally effective without added morbidity and shortened length of stay by about 0.4 days. Note the honest size of that evidence: the recommendation is graded strong, but the underlying evidence is moderate to low, and most of it is observational rather than randomized. So this is a reason to default to neuraxial and to plan it deliberately, not a reason to override a patient who refuses it or a coagulation picture that forbids it. Tick "regional preferred" to plan it as the primary technique, and check antithrombotic timing before you site it.', ['icaros-2019', 'johnson-2016', 'asra-anticoag'], null, { 'icaros-2019': 269, 'johnson-2016': 163 });
    else if (!input.regionalPreferred && tags.has('extremity') && !ctx.aspirationRisk)
      add('regional_option', 'Regional or neuraxial is equally standard here', 'Both general and neuraxial are routine for this procedure. Tick "regional preferred" to plan it as the primary technique, and check antithrombotic timing first.', ['asra-anticoag']);

    const kind = o => (o.id.startsWith('ett') ? 'ett' : o.id);
    const seen = new Set(), list = options.filter(o => { const k = kind(o); if (seen.has(k)) return false; seen.add(k); return true; });
    const chosen = list[0];
    const backup = list.find(o => kind(o) !== kind(chosen) && o.id !== 'regional' && o.id !== 'regional_option') ||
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

  // Maximum cuff inflation volumes from the same table as the sizes (Nagelhout
  // Table 24.7, p. 544), first-generation column. Second-generation devices such as
  // the Supreme take more, so the note says to check the device in your hand.
  const LMA_CUFF_MAX = { '1': 4, '1.5': 7, '2': 10, '2.5': 14, '3': 20, '4': 30, '5': 40 };
  function lmaCuffNote(size) {
    const mL = LMA_CUFF_MAX[size];
    if (!mL) return ' Size 6 sits beyond the range of the sizing table, so check the maximum cuff volume on the device itself.';
    return ' Inflate to a seal, not to a volume: the maximum for this size is ' + mL
      + ' mL of air on the Classic, Unique, ProSeal, Flexible and Fastrach. Second-generation devices such as the Supreme take more, so check the device in your hand.';
  }


  const WNAME = { TBW: 'actual weight', LBW: 'lean weight', IBW: 'ideal weight' };
  function fmt(x) { return x >= 100 ? String(Math.round(x)) : x >= 10 ? String(C.round(x, 0)) : x >= 1 ? String(C.round(x, 2)) : String(C.round(x, 3)); }
  // A fixed dose is an authored value from a label or guideline, so print it as written.
  // Rounding a computed per-kg dose to whole mg is fine; rounding 12.5 mg to 13 mg is not.
  function fmtFixed(x) { return String(Math.round(x * 1000) / 1000); }
  function doseFor(use, w, ctx, extra = {}) {
    const unit = use.unit || 'mg';
    if (use.pedBlocked) return { text: 'no labeled pediatric dose for this age', basis: 'Look it up in a pediatric reference', pending: true, pedPending: true };
    if (use.rate && ctx.ped && !use.allowAdult && use.weight === 'fixed') return { text: 'adult infusion, not for children', basis: 'Look up the weight-based pediatric rate', pending: true, pedPending: true };
    if (use.rate) return { text: use.rate, basis: use.weight === 'fixed' ? '' : 'mcg/kg/min on ' + (WNAME[use.weight] || 'weight') + (w[use.weight] ? ' (' + fmt(w[use.weight]) + ' kg)' : '') };
    if (use.ratio != null) {
      if (!extra.neoRange) return { text: use.label, basis: '' };
      return { text: fmt(extra.neoRange[0] * use.ratio) + ' to ' + fmt(extra.neoRange[1] * use.ratio) + ' ' + unit, basis: '0.2 mg per 1 mg neostigmine' };
    }
    if (use.fixed !== undefined) {
      if (ctx.ped && !use.allowAdult && !use.pedFixed) return { text: 'adult fixed dose, not for children', basis: 'Look up the weight-based pediatric dose', pending: true, pedPending: true };
      let f = use.fixed;
      if (use.reducedFixed && ctx.ketorolacReduced) f = use.reducedFixed;
      if (!f) return { text: 'dose pending', basis: '', pending: true };
      return { text: (f[0] === f[1] ? fmtFixed(f[0]) : fmtFixed(f[0]) + ' to ' + fmtFixed(f[1])) + ' ' + unit, basis: 'fixed dose' + (use.reducedFixed && ctx.ketorolacReduced ? ' (reduced: age 65+, renal or under 50 kg)' : '') };
    }
    if (use.perKg) {
      let key = ctx.ped ? 'TBW' : use.weight, kg = w[key];
      let fallback = '';
      if (!kg && w.TBW) { kg = w.TBW; fallback = ' (lean weight unavailable; actual weight used)'; key = 'TBW'; }
      if (!kg) return { text: use.perKg[0] + (use.perKg[1] !== use.perKg[0] ? ' to ' + use.perKg[1] : '') + ' ' + unit + '/kg', basis: 'enter weight for a dose' };
      let lo = use.perKg[0] * kg, hi = use.perKg[1] * kg, cap = '';
      if (use.maxTotal != null && hi > use.maxTotal) { hi = use.maxTotal; lo = Math.min(lo, hi); cap = ', capped at ' + use.maxTotal + ' ' + unit; }
      if (use.singleMax != null && hi > use.singleMax) { hi = use.singleMax; lo = Math.min(lo, hi); cap = ', capped at ' + use.singleMax + ' ' + unit + ' per dose'; }
      const range = lo === hi ? fmt(lo) : fmt(lo) + ' to ' + fmt(hi);
      const typ = use.typicalPerKg ? '; typical ' + fmt(use.typicalPerKg * kg) + ' ' + unit : '';
      return { text: range + ' ' + unit + typ, basis: use.perKg[0] + (use.perKg[1] !== use.perKg[0] ? ' to ' + use.perKg[1] : '') + ' ' + unit + '/kg x ' + fmt(kg) + ' kg ' + (WNAME[key] || '') + fallback + cap, lo, hi };
    }
    return { text: use.label, basis: '' };
  }

  function drugPlan(data, f, ctx, tech, w, extraFacts) {
    const byId = Object.fromEntries((data.drugs || []).map(d => [d.id, d]));
    if (!data.drugs || !data.drugs.length) return [];
    const order = { avoid: 0, caution: 1, consider: 2 };
    const flagsOf = d => (d.flags || []).filter(x => test(x.when, f)).map(x => ({ level: x.level, text: x.text, sourceIds: x.src || [] })).sort((a, b) => order[a.level] - order[b.level]);
    const avoid = id => flagsOf(byId[id]).some(x => x.level === 'avoid');
    const out = [];
    const add = (role, id, useId, note, extra) => {
      const d = byId[id]; if (!d) return null;
      let use = d.uses.find(u => u.use === useId) || d.uses[0];
      let pedNote = null;
      if (ctx.ped) {
        const kg = w.TBW;
        const cands = (d.pedUses || []).filter(u => u.use === useId);
        const match = cands.find(u => (u.ageMin == null || ctx.age >= u.ageMin) && (u.ageMax == null || ctx.age < u.ageMax)
          && (u.minWeightKg == null || (kg != null && kg >= u.minWeightKg)) && (u.maxWeightKg == null || (kg != null && kg < u.maxWeightKg)));
        if (match && match.useAdult) { use = { ...use, allowAdult: true }; pedNote = 'Adult dosing applies at this age or weight.'; }
        else if (match) {
          use = { ...use, ...match };
          if (match.perKg) { delete use.fixed; delete use.rate; if (match.typicalPerKg == null) delete use.typicalPerKg; if (match.maxTotal == null) delete use.maxTotal; if (match.singleMax == null) delete use.singleMax; }
          if (match.fixed !== undefined) { delete use.perKg; delete use.rate; use.pedFixed = true; }
          if (match.rate) { delete use.fixed; delete use.perKg; }
          pedNote = 'Pediatric dose.';
        }
        else if (cands.length) { use = { ...use, fixed: null, perKg: null, rate: null, pedBlocked: true }; pedNote = 'No pediatric dose on the label for this age.'; }
      }
      const item = { role, drugId: id, name: d.name, use: use.label, weightSrc: (ctx.ped && !(d.pedUses || []).some(u => u.use === useId && u.weightSrc)) ? null : (use.weightSrc || null), dose: doseFor(use, w, ctx, extra), onset: use.onset || null, peak: use.peak || null, peakNA: use.peakNA || null, peakNotStated: use.peakNotStated || null, peakNotStatedSrc: use.peakNotStatedSrc || null, peakAlsoSrc: use.peakAlsoSrc || null, peakNotStatedPage: use.peakNotStatedPage || null, duration: use.duration || null, kineticSrc: use.kineticSrc || null, kineticPage: use.kineticPage || null, why: use.why || '', // A note that only discusses adult obesity dosing-weight tables is noise on a child's
        // plan, where every dose is on actual weight and the plan already says so.
        note: [pedNote, (ctx.ped && use.noteAdultOnly) ? null : use.note, note].filter(Boolean).join(' '), flags: flagsOf(d), sourceIds: use.src || d.sourceIds };
      out.push(item); return item;
    };
    const general = ['ett', 'ett_rsi', 'lma', 'ett_fallback'].includes(tech.chosen.id);
    const ett = ['ett', 'ett_rsi', 'ett_fallback'].includes(tech.chosen.id);
    const midazUse = ctx.ageOver60 || ctx.propofolReduced ? 'sedation_older' : 'sedation';
    // Premedication and anxiolysis
    const mz = add('Premedication', 'midazolam', midazUse); if (mz) mz.recommended = !ctx.osa && !ctx.stopBangHigh;
    const dex = add('Premedication', 'dexmedetomidine', 'procedural_load', 'Option when benzodiazepines are best avoided (OSA, older patients).'); if (dex) dex.recommended = tech.chosen.id === 'mac' && (ctx.osa || ctx.stopBangHigh);
    add('Premedication', 'dexmedetomidine', 'ivp');
    add('Premedication', 'fentanyl', 'premed');
    if (tech.chosen.id === 'mac') {
      const pr = add('Sedation', 'propofol', 'mac'); if (pr) pr.recommended = true;
      add('Sedation', 'dexmedetomidine', 'procedural_maint');
    } else if (general) {
      // In sepsis and critical illness the adrenal question makes etomidate contested, so it is
      // offered but not preferred; for valve disease or a poor EF that concern does not apply.
      const order1 = ctx.septicRisk
        ? ['ketamine', 'etomidate', 'propofol', 'midazolam']
        : ctx.hemoRisk
          ? ['etomidate', 'ketamine', 'propofol', 'midazolam']
          : ['propofol', 'etomidate', 'ketamine', 'midazolam'];
      const pick = order1.find(id => !avoid(id)) || order1[0];
      const mzInd = ctx.propofolReduced && !ctx.ageOver65 ? 'induction_debilitated' : (ctx.age != null && ctx.age >= 55 ? 'induction_older' : 'induction');
      for (const id of order1) {
        const useId = id === 'propofol' ? (ctx.propofolReduced ? 'induction_reduced' : 'induction') : id === 'midazolam' ? mzInd : 'induction';
        const it = add('Induction', id, useId, id === pick ? '' : 'Alternative.');
        if (it) it.recommended = id === pick;
      }
      add('Opioid', 'fentanyl', 'induction');
      // Remifentanil is the opioid you reach for when the case needs a prompt neurologic
      // exam or evoked-potential monitoring, and it was missing entirely. Recommended where
      // waking up assessable matters more than residual analgesia.
      const rem = add('Opioid', 'remifentanil', 'infusion');
      if (rem) rem.recommended = f.has('cond:raised_icp') || !!ctx.neuroCase;
      add('Opioid', 'remifentanil', 'bolus');
      // Morphine is the long-acting cover given before emergence; not recommended by default
      // because fentanyl is the intraoperative first line, and its renal flag is an avoid.
      add('Opioid', 'morphine', 'analgesia');
      if (tech.chosen.id === 'ett_rsi') {
        const sAvoid = avoid('succinylcholine');
        const s = add('Muscle relaxant', 'succinylcholine', 'intubation'); if (s) s.recommended = !sAvoid;
        const r = add('Muscle relaxant', 'rocuronium', 'rsi'); if (r) r.recommended = sAvoid;
      } else if (['ett', 'ett_fallback'].includes(tech.chosen.id)) {
        // Nagelhout's properties table puts 70 to 90% of rocuronium's elimination in the
        // liver, so it is the weaker first choice once the liver has failed; it stays on the
        // plan as an option, but the recommendation moves to cisatracurium below.
        const r = add('Muscle relaxant', 'rocuronium', 'intubation');
        if (r) r.recommended = !f.has('cond:cirrhosis');
      }
      // Cisatracurium was absent entirely, so an ESRD-on-dialysis patient was offered
      // rocuronium and nothing else. Hofmann elimination and ester hydrolysis are
      // organ-independent, which is the whole reason it is the relaxant of choice when the
      // kidney or liver cannot be relied on to clear one.
      const organIndependent = ['cond:esrd_dialysis', 'cond:esrd_no_dialysis', 'cond:ckd',
        'cond:cirrhosis'].some(c => f.has(c));
      if (ett) {
        const ci = add('Muscle relaxant', 'cisatracurium', 'intubation');
        if (ci) ci.recommended = organIndependent && !avoid('cisatracurium');
        add('Muscle relaxant', 'cisatracurium', 'maintenance');
        // Vecuronium sits between the two: reversible by sugammadex like rocuronium, but
        // cleared by liver and kidney like neither benzylisoquinolinium, so it is an option
        // rather than a recommendation and the flags say where it does not belong.
        add('Muscle relaxant', 'vecuronium', 'intubation');
        add('Muscle relaxant', 'vecuronium', 'maintenance');
        add('Muscle relaxant', 'cisatracurium', 'infusion');
      }
      if (ett) {
        const sg = add('Reversal', 'sugammadex', 'ptc'); if (sg) sg.recommended = !avoid('sugammadex');
        add('Reversal', 'sugammadex', 't2');
        add('Reversal', 'sugammadex', 'immediate', 'Rescue dose after rocuronium RSI when you cannot intubate or ventilate.');
        const neo = add('Reversal', 'neostigmine', 'reversal'); if (neo) neo.recommended = avoid('sugammadex');
        add('Reversal', 'glycopyrrolate', 'with_neostigmine', '', { neoRange: neo && neo.dose.lo != null ? [neo.dose.lo, neo.dose.hi] : null });
      }
    } else if (tech.chosen.id === 'regional') {
      add('Sedation', 'propofol', 'mac');
      add('Sedation', 'dexmedetomidine', 'procedural_maint');
    }
    if (['large', 'moderate'].includes(ctx.surgeryEbl)) {
      const tx = add('Blood conservation', 'tranexamic_acid', 'bolus');
      if (tx) tx.recommended = ctx.surgeryEbl === 'large' && !avoid('tranexamic_acid');
      add('Blood conservation', 'tranexamic_acid', 'infusion');
    }
    // Multimodal analgesia
    const apap = add('Multimodal analgesia', 'acetaminophen', 'analgesia'); if (apap) apap.recommended = !avoid('acetaminophen');
    const kt = add('Multimodal analgesia', 'ketorolac', 'single'); if (kt) kt.recommended = !avoid('ketorolac') && !kt.flags.some(x => x.level === 'caution');
    const ka = add('Multimodal analgesia', 'ketamine_analgesia', 'bolus'); if (ka) ka.recommended = (ctx.osa || ctx.stopBangHigh || ctx.opioidTolerant) && !avoid('ketamine_analgesia');
    add('Multimodal analgesia', 'magnesium', 'analgesia');
    if (f.has('cond:pregnant') || f.has('cond:pregnant_t2')) add('Rescue', 'magnesium', 'preeclampsia');
    add('Multimodal analgesia', 'celecoxib', ctx.ageOver65 ? 'preop_older' : 'preop');
    add('Multimodal analgesia', 'gabapentin', 'preop');
    add('Multimodal analgesia', 'pregabalin', 'preop');
    add('Multimodal analgesia', 'lidocaine', 'infusion');
    if (general) add('Multimodal analgesia', 'hydromorphone', 'analgesia');
    add('Local anesthetic limits', 'lidocaine', 'max_plain');
    add('Local anesthetic limits', 'bupivacaine', 'max_plain');
    add('Local anesthetic limits', 'ropivacaine', 'max_plain');
    // PONV: fifth consensus guideline advises at least two interventions at any risk level
    const ponvOrder = ['ondansetron', 'granisetron', 'dexamethasone', 'amisulpride', 'palonosetron', 'haloperidol', 'aprepitant', 'scopolamine', 'droperidol', 'metoclopramide', 'diphenhydramine', 'promethazine'];
    const want = Math.max(2, Math.min(4, ctx.apfel || 0));
    // Prophylaxis must combine different classes, so only one agent per class is recommended.
    const ponvClass = { ondansetron: '5HT3', granisetron: '5HT3', palonosetron: '5HT3', dexamethasone: 'steroid', amisulpride: 'D2', haloperidol: 'D2', droperidol: 'D2', metoclopramide: 'D2', aprepitant: 'NK1', scopolamine: 'anticholinergic', diphenhydramine: 'antihistamine', promethazine: 'antihistamine' };
    let chosen = 0; const usedClasses = new Set();
    for (const id of ponvOrder) {
      const cls = ponvClass[id];
      const classTaken = usedClasses.has(cls);
      const it = add('PONV', id, 'ponv',
        classTaken ? 'Same class as an agent already chosen; prophylaxis should combine different classes.'
        : (chosen >= 2 && chosen < want ? 'Third or fourth agent at higher Apfel scores is a tool choice; the guideline sets two interventions as the minimum and does not clearly endorse more than two.' : ''));
      if (!it) continue;
      if (chosen < want && !classTaken && !avoid(id) && !(id === 'scopolamine' && ctx.ageOver65)) { it.recommended = true; chosen++; usedClasses.add(cls); }
    }
    add('PONV', 'amisulpride', 'rescue', 'The one agent FDA approved for rescue after prophylaxis of another class has failed; treat breakthrough PONV with a different class than the prophylaxis.');
    // Top drawer and rescue
    add('Hypotension', 'phenylephrine', 'bolus');
    add('Hypotension', 'ephedrine', 'bolus');
    add('Hypotension', 'epinephrine', 'infusion');
add('Hypotension', 'norepinephrine', 'infusion');
    add('Hypotension', 'vasopressin', 'infusion');
    add('Hypertension and heart rate', 'labetalol', 'bolus');
    add('Hypertension and heart rate', 'esmolol', 'periop');
    add('Hypertension and heart rate', 'metoprolol', 'iv');
    add('Hypertension and heart rate', 'hydralazine', 'iv');
    add('Hypertension and heart rate', 'nitroglycerin', 'infusion');
    add('Hypertension and heart rate', 'nicardipine', 'infusion');
    add('Rescue', 'atropine', 'antivagal');
    add('Rescue', 'glycopyrrolate', 'intraop');
    add('Rescue', 'epinephrine', 'anaphylaxis');
    add('Rescue', 'albuterol', 'bronchospasm');
    add('Rescue', 'calcium_chloride', 'hypocalcemia');
    add('Rescue', 'naloxone', 'postop');
    add('Rescue', 'flumazenil', 'sedation');
    add('Rescue', 'dantrolene', 'mh');
    // Mark the best pick in each cardiovascular group for this patient
    const hr = out.filter(x => x.role === 'Hypertension and heart rate');
    const firstOk = hr.find(x => !x.flags.some(fl => fl.level === 'avoid')); if (firstOk) firstOk.recommended = true;
    // A card cannot be both "recommended" and "no labeled pediatric dose for this age": the
    // plan would be telling the reader to give something it has just refused to dose. The
    // recommendation flags are set per drug above, so this clears them in one place.
    for (const card of out) if (card.dose && card.dose.pending) card.recommended = false;
    return out;
  }


  // Crisis quick cards, dosed for this patient. Steps follow the cited source; see sources.json.
  function crisisCards(w, ctx) {
    const ped = !!ctx.ped, pedAge = ctx.age;
    const kg = w.TBW, n = (x, d = 0) => (kg == null ? null : C.round(x, d));
    const per = (mgkg, max, unit = 'mg') => kg == null ? mgkg + ' ' + unit + '/kg' : fmt(Math.min(mgkg * kg, max ?? Infinity)) + ' ' + unit + ' (' + mgkg + ' ' + unit + '/kg' + (max != null && mgkg * kg > max ? ', capped at ' + max : '') + ')';
    const cards = [];
    const dant = kg == null ? null : 2.5 * kg;
    cards.push({ id: 'mh', name: 'Malignant hyperthermia', relevant: !!ctx.mh,
      recognize: 'Rising EtCO2 despite more ventilation, tachycardia, rigidity or masseter spasm, acidosis; temperature rise is often late',
      steps: [
        'Stop volatile agent and succinylcholine; tell the surgeon; call for help and the MH cart. MHAUS hotline 1-800-644-9737',
        'Hyperventilate with 100% O2 at 10 L/min; add charcoal filters to both limbs if available',
        'Dantrolene 2.5 mg/kg IV rapidly' + (dant ? ' = ' + fmt(dant) + ' mg (Ryanodex ' + Math.ceil(dant / 250) + (Math.ceil(dant / 250) === 1 ? ' vial' : ' vials') + ' of 250 mg, each in 5 mL; or Dantrium/Revonto ' + Math.ceil(dant / 20) + ' vials of 20 mg, each in 60 mL)' : '') + '. Repeat until EtCO2, rigidity and heart rate come down; more than 10 mg/kg may be needed',
        'Bicarbonate 1 to 2 mEq/kg' + (kg ? ' (' + n(kg) + ' to ' + n(2 * kg) + ' mEq)' : '') + ' if base excess worse than -8',
        'Cool if core temp over 39 C; stop cooling under 38 C',
        'Hyperkalemia: calcium chloride ' + per(10, 2000) + '; ' + (ped ? 'insulin 0.1 units/kg' + (kg ? ' = ' + fmt(0.1 * kg) + ' units' : '') + ' IV with 2 mL/kg of 25% dextrose' + (kg ? ' = ' + fmt(2 * kg) + ' mL' : '') : 'insulin 10 units IV with 50 mL D50') + '; check glucose hourly',
        'Arrhythmias: standard drugs, but no calcium channel blockers',
        'Urine output over 1 mL/kg/h; ICU or PACU for at least 24 h'
      ], sourceIds: ['mhaus-crisis'] });
    const big = kg != null && kg > 70, ib = w.IBW;
    cards.push({ id: 'last', name: 'Local anesthetic systemic toxicity (LAST)', relevant: !!ctx.regional,
      recognize: 'Perioral numbness, tinnitus, agitation, seizures, then arrhythmia or cardiovascular collapse; can be delayed up to an hour',
      steps: [
        'Stop the local anesthetic; call for help and the LAST kit; alert the nearest bypass team',
        'Airway: 100% O2, avoid hyperventilation; secure the airway if needed',
        'Seizures: benzodiazepine first (midazolam); avoid large propofol doses, especially if unstable',
        'Lipid emulsion 20%: ' + (kg == null ? 'add weight to dose it' : big ? 'bolus 100 mL over 2 to 3 min, then 200 to 250 mL over 15 to 20 min' : 'bolus 1.5 mL/kg over 2 to 3 min' + (ib ? ' = ' + fmt(1.5 * ib) + ' mL' : '') + ', then 0.25 mL/kg/min' + (ib ? ' = ' + fmt(0.25 * ib) + ' mL/min' : '') + (ped ? ' (actual weight)' : ' (ideal body weight)')) + '. Repeat the bolus once or twice and double the infusion if still unstable; upper limit about 12 mL/kg',
        'Cardiac arrest: ACLS with epinephrine reduced to 1 mcg/kg or less' + (kg ? ' (' + fmt(Math.min(kg, 100)) + ' mcg or less)' : '') + '. Avoid vasopressin, calcium channel blockers, beta blockers and more local anesthetic',
        'Monitor at least 4 to 6 h after a cardiovascular event, 2 h after a seizure only'
      ], sourceIds: ['asra-last'], weightNote: ped ? 'In children the checklist doses lipid by weight: 1.5 mL/kg bolus then 0.25 mL/kg/min, same upper limit of about 12 mL/kg' : ((!big && kg != null) ? 'Ideal body weight for patients 70 kg or less: confirm against the checklist PDF' : null) });
    cards.push({ id: 'anaphylaxis', name: 'Anaphylaxis', relevant: !!ctx.allergyRisk,
      recognize: 'Hypotension, bronchospasm, rising airway pressure, falling EtCO2, rash or flushing (often absent in severe cases)',
      steps: [
        'Remove the likely trigger (antibiotic, relaxant, chlorhexidine, latex, dye); call for help; 100% O2',
        ped
          ? 'Epinephrine 1 mcg/kg IV' + (kg ? ' = ' + fmt(Math.min(kg, 50)) + ' mcg' : '') + ', repeat as needed; or 0.01 mg/kg IM into the thigh' + (kg ? ' = ' + fmt(Math.min(0.01 * kg, 0.5)) + ' mg' : '') + ', max 0.5 mg IM'
          : 'Epinephrine 50 mcg IV (0.5 mL of 1:10,000), repeat as needed; 0.5 mg IM if no IV',
        'Crystalloid 20 mL/kg' + (kg ? ' (' + n(20 * kg, -1) + ' mL)' : '') + ' rapidly, repeat until BP recovers',
        'Poor response to boluses: start an epinephrine infusion; involve ICU early',
        'Refractory: vasopressin 2 units; glucagon 1 mg if on a beta blocker',
        'Systolic under 50 or arrest: start CPR',
        'Steroids and antihistamines are no longer first-line acute treatment; send tryptase'
      ], sourceIds: ['rcuk-anaphylaxis', 'aa-qrh-anaphylaxis'].concat(ped ? ['label-epinephrine'] : []) });
    cards.push({ id: 'bronchospasm', name: 'Bronchospasm', relevant: !!ctx.reactiveAirway,
      recognize: 'Expiratory wheeze, prolonged expiration, rising airway pressure, upsloping EtCO2 trace, falling SpO2; a silent chest can mean severe spasm',
      steps: [
        'Rule out mimics first: kinked, mainstem or misplaced tube, secretions, pulmonary edema, laryngospasm; consider anaphylaxis and aspiration',
        '100% O2; deepen with propofol or volatile agent; hand ventilate to feel compliance; longer expiratory time and watch for auto-PEEP',
        'First line: inhaled albuterol (salbutamol) by inhaler into the circuit or nebulizer'
          + (ped
            ? (pedAge != null && pedAge < 5
              ? '; nebulized 0.63 to 2.5 mg under 5 years'
              : '; nebulized 1.25 to 5 mg from 5 years')
            : ', 5 mg nebulized')
          + '. Most of a metered dose is lost in the circuit, so it takes far more puffs than by mouth',
        'Epinephrine slow IV 0.1 to 1 mcg/kg' + (kg ? ' (' + fmt(Math.min(0.1 * kg, 10)) + ' to ' + fmt(Math.min(kg, 100)) + ' mcg)' : ' (adult 10 to 100 mcg)'),
        (ped
          ? 'Magnesium ' + (kg == null ? '25 to 45 mg/kg' : fmt(Math.min(25 * kg, 2000)) + ' to ' + fmt(Math.min(45 * kg, 2000)) + ' mg (25 to 45 mg/kg'
              + (45 * kg > 2000 ? ', capped at 2000' : '') + ')') + ' IV over 30 min'
          : 'Magnesium ' + per(50, 2000) + ' IV over 20 min'),
        (ped
          ? 'Ketamine ' + per(1, 100) + ' bolus, allowing time for effect before repeating, then 1 to 3 mg/kg/h if needed'
          : 'Ketamine 20 mg bolus, then 1 to 3 mg/kg/h if needed')
          + '; hydrocortisone ' + per(4, 200) + ' IV'
      ], sourceIds: ['aa-qrh-bronchospasm'].concat(ped ? ['nagelhout-asthma', 'miller-ped-asthma'] : []) });
    const procMax = kg == null ? null : 17 * kg;
    cards.push({ id: 'laryngospasm', name: 'Laryngospasm', relevant: !!ctx.laryngospasmRisk,
      recognize: 'Stridor or silent obstruction, chest moving with no bag movement, falling SpO2; usually in a light plane or at emergence',
      steps: [
        'Remove the stimulus; suction under direct view; call for help',
        'Jaw thrust and 100% O2 by tight mask with CPAP',
        'Deepen with propofol 0.25 to 0.5 mg/kg' + (kg ? ' (' + fmt(0.25 * kg) + ' to ' + fmt(0.5 * kg) + ' mg)' : ''),
        'Still obstructed or SpO2 falling: succinylcholine IV (QRH lists 0.25 to 0.5 mg/kg' + (kg ? ', ' + fmt(0.25 * kg) + ' to ' + fmt(0.5 * kg) + ' mg' : '') + '), or IM if no IV: ' + per(4, 150) + '; then intubate if needed',
        'Atropine for bradycardia, especially after succinylcholine',
        'Afterward: watch for aspiration and negative-pressure pulmonary edema'
      ], sourceIds: ['aa-qrh-laryngospasm', 'gavel-2014'] });
    cards.push({ id: 'embolism', name: 'Embolism: air, thrombus or cement', relevant: !!ctx.embolismRisk,
      recognize: 'Sudden drop in EtCO2 with hypoxia and hypotension, then arrhythmia or arrest. Air: open veins above the heart (sitting, beach chair, craniotomy, spine, cesarean, laparoscopy). Cement: at cementing or prosthesis insertion',
      steps: [
        'All: tell the surgeon, 100% O2, call for help; support the right heart with fluids and vasopressors (epinephrine for collapse); CPR if arrest',
        'Air: flood the field with saline, stop nitrous oxide, lower the surgical site below the heart if possible, aspirate from a multi-orifice central line; left side down with head down may move air out of the RV outflow',
        'Laparoscopy: stop insufflation and release the pneumoperitoneum',
        'Cement prevention: surgeon announces cementing; cement placed retrograde with a suction catheter and plug, without excess pressure; arterial line or cuff on stat mode; vasopressors drawn up and patient fluid-resuscitated before cementing',
        'Thrombus (PE): echo for RV dilation or clot; avoid hypoxia, hypercarbia and acidosis that raise PVR; support the RV with vasopressors; with surgeon and team, choose a perfusion step (systemic thrombolysis, catheter treatment or surgical embolectomy); CPR if arrest'
      ], sourceIds: ['mirski-2007', 'aagbi-bcis-2015', 'cruz-2023-pe'] });
    cards.push({ id: 'bradycardia', name: 'Bradycardia', relevant: !!ctx.bradyRisk,
      recognize: 'HR usually under 50 with hypotension, altered mental status, ischemia or heart failure',
      steps: [
        'Look for the cause first: hypoxia; vagal stimulus (insufflation, traction, eye pressure, carotid manipulation) so ask the surgeon to stop; high spinal; drugs (succinylcholine, neostigmine, dexmedetomidine, opioids, beta blockers)',
        ped
          ? 'Bradycardia in a child is usually hypoxia until proven otherwise: oxygenate and ventilate first. If HR stays under 60 with poor perfusion despite oxygenation and ventilation, start CPR. Then epinephrine ' + per(0.01, 1) + ', max 1 mg a dose, and atropine ' + per(0.02, 0.5) + ' for increased vagal tone or AV block, repeated once, 0.5 mg maximum a dose' + (kg != null && 0.02 * kg < 0.1 ? '. At this weight 0.02 mg/kg computes below the 0.1 mg minimum PALS sets for bradycardia, so give 0.1 mg' : '') + ' (PALS)'
          : 'Atropine 1 mg IV, repeat every 3 to 5 min, max 3 mg',
        (ped
          ? 'Still bradycardic: repeat epinephrine every 3 to 5 min, consider an epinephrine or dopamine infusion per your pediatric guidance, and consider pacing. Atropine may be repeated once'
          : 'Atropine not working: transcutaneous pacing, or epinephrine infusion 2 to 10 mcg/min, or dopamine 5 to 20 mcg/kg/min' + (kg ? ' (' + fmt(5 * kg) + ' to ' + fmt(20 * kg) + ' mcg/min)' : '')),
        'Consider transvenous pacing and expert help; check potassium',
        'Milder anesthesia-related bradycardia: glycopyrrolate or a smaller atropine dose is common practice (see the drug drawer)'
      ], sourceIds: ped ? ['pals-2020', 'core-texts'] : ['aha-2025-brady', 'core-texts'] });
    cards.push({ id: 'tachycardia', name: 'Tachycardia', relevant: !!ctx.tachyRisk,
      recognize: 'HR usually 150 or more for a tachyarrhythmia; check whether it is causing hypotension, ischemia, heart failure or shock',
      steps: [
        'Sinus tachycardia: treat the cause (light anesthesia, pain, hypovolemia, bleeding, hypercarbia, hypoxia, anaphylaxis, MH); do not just slow the rate',
        'Unstable: synchronized cardioversion, sedate when feasible; use the device energy setting (maximum if unknown)',
        ped
          ? 'Regular narrow complex (SVT): adenosine 0.1 mg/kg' + (kg ? ' = ' + fmt(Math.min(0.1 * kg, 6)) + ' mg' : '') + ' rapid push, max 6 mg; second dose 0.2 mg/kg' + (kg ? ' = ' + fmt(Math.min(0.2 * kg, 12)) + ' mg' : '') + ', max 12 mg. Unstable: synchronized cardioversion 0.5 to 1 J/kg' + (kg ? ' = ' + fmt(0.5 * kg) + ' to ' + fmt(kg) + ' J' : '') + ', then 2 J/kg' + (kg ? ' = ' + fmt(2 * kg) + ' J' : '') + ' (PALS)'
          : 'Regular narrow complex: adenosine 6 mg rapid IV push with flush, then 12 mg if needed',
        (ped
          ? 'Stable wide complex: amiodarone 5 mg/kg' + (kg ? ' = ' + fmt(5 * kg) + ' mg' : '') + ' over 20 to 60 min, or procainamide 15 mg/kg' + (kg ? ' = ' + fmt(15 * kg) + ' mg' : '') + ' over 30 to 60 min; do not give both; expert consultation (PALS)'
          : 'Stable wide complex: amiodarone 150 mg over 10 min, then 1 mg/min for 6 h; or procainamide 20 to 50 mg/min up to 17 mg/kg' + (procMax ? ' (' + fmt(procMax) + ' mg)' : '') + ', avoided with long QT or heart failure'),
        'Rate control for AF or flutter once stable: esmolol or metoprolol (see the drug drawer)'
      ], sourceIds: ped ? ['pals-2020', 'core-texts'] : ['aha-2025-tachy', 'core-texts'] });
    return cards;
  }


  // Ventilation plan: consensus targets plus the adjustments this patient needs.
  // Minimum alveolar concentration: the baseline numbers, what moves them, and this patient's own
  // modifiers. The age adjustment is the linear approximation the texts describe, not a precise
  // model, and the texts disagree on the reference age, so both are shown rather than one picked.
  function macPlan(ctx) {
    const { age, ped, conds, meds, pregnant } = ctx;
    // Flood, Table 4.5: MAC in 30-55 year olds at 37 C, one atmosphere.
    const AGENTS = [
      { name: 'Sevoflurane', mac: 1.8 }, { name: 'Isoflurane', mac: 1.17 },
      { name: 'Desflurane', mac: 6.6 }, { name: 'Nitrous oxide', mac: 104 },
    ];
    let pct = null, agents = AGENTS;
    // The 6%-per-decade line is an adult model anchored at 40. Children are not small adults here:
    // MAC peaks in infancy and falls through childhood, so extrapolating the adult line backwards
    // would invent a number. Show the baseline table and say so, as the tool does for IBW.
    if (age != null && age >= 1 && !ped) {
      // ~6% per decade. Barash gives 22% from age 40 to 80, so this linear form runs slightly steep.
      pct = Math.round(-6 * ((age - 40) / 10)) || 0; // || 0 so the reference age reads 0, not -0
      const f = 1 + pct / 100;
      agents = AGENTS.map(a => ({ ...a, adj: Math.round(a.mac * f * 100) / 100 }));
    }
    const up = [
      { text: 'Hyperthermia', sourceIds: ['book-flood'], page: 423 },
      { text: 'Red hair: about 19% higher than dark-haired women in the study behind this', sourceIds: ['book-barash'], page: 1409 },
      { text: 'Acute cocaine, methamphetamine or amphetamine, which raise CNS catecholamines', sourceIds: ['book-flood'], page: 423 },
      { text: 'Hypernatremia', sourceIds: ['book-flood'], page: 423 },
      { text: 'Cyclosporine', sourceIds: ['book-flood'], page: 423 },
    ];
    const down = [
      { text: 'Increasing age, about 6% per decade', sourceIds: ['book-flood'], page: 422 },
      { text: 'Pregnancy, by nearly 30%, returning to normal 12 to 72 hours postpartum', sourceIds: ['book-flood'], page: 422 },
      { text: 'Hypothermia', sourceIds: ['book-flood'], page: 423 },
      { text: 'Premedication, alpha-2 agonists such as dexmedetomidine and clonidine, and neuraxial opioids', sourceIds: ['book-flood'], page: 423 },
      { text: 'Acute alcohol ingestion', sourceIds: ['book-flood'], page: 423 },
      { text: 'Lidocaine', sourceIds: ['book-flood'], page: 423 },
      { text: 'Hyponatremia', sourceIds: ['book-flood'], page: 423 },
      { text: 'PaO2 under 38 mm Hg, mean arterial pressure under 40 mm Hg, cardiopulmonary bypass', sourceIds: ['book-flood'], page: 423 },
    ];
    const none = [
      { text: 'Sex, and duration of anesthesia', sourceIds: ['book-flood'], page: 423 },
      { text: 'Thyroid gland dysfunction', sourceIds: ['book-flood'], page: 424 },
      { text: 'Hyperkalemia or hypokalemia, and PaCO2 between 15 and 95 mm Hg', sourceIds: ['book-flood'], page: 424 },
      { text: 'Metabolic alkalosis, and hypertension', sourceIds: ['book-nagelhout'], page: 116 },
    ];
    // A real disagreement between the texts, on something students are tested on. Show both.
    const conflict = {
      text: 'Chronic alcohol use: Nagelhout lists it as raising MAC, while Flood\u2019s table lists it under no change. Know which your program tests.',
      pages: { 'book-nagelhout': 116, 'book-flood': 423 },
      sourceIds: ['book-nagelhout', 'book-flood'],
    };
    const mine = [];
    if (pct != null && pct !== 0 && !ped) {
      mine.push({
        text: (pct < 0 ? 'Age ' + age + ': roughly ' + Math.abs(pct) + '% below the 40-year-old value'
          : 'Age ' + age + ': roughly ' + pct + '% above the 40-year-old value')
          + '. Texts differ on where the clock starts, Miller from age 30 and Barash and Stoelting from 40, so treat this as a starting dial and not a target',
        sourceIds: ['book-barash', 'book-miller'], pages: { 'book-barash': 1409, 'book-miller': 9251 },
      });
    }
    if (pregnant) mine.push({ text: 'Pregnant: expect MAC down by nearly 30%, and remember awareness after cesarean is commoner than in most other surgery', sourceIds: ['book-flood'], page: 422 });
    if (conds.has('stimulant_use')) mine.push({ text: 'Stimulant use: acute cocaine, methamphetamine or amphetamine raises MAC', sourceIds: ['book-flood'], page: 423 });
    if (conds.has('alcohol_dependence')) mine.push({ text: conflict.text, sourceIds: conflict.sourceIds, pages: conflict.pages });
    if (meds.has('clonidine')) mine.push({ text: 'Home alpha-2 agonist: MAC is already lowered before you start', sourceIds: ['book-flood'], page: 423 });
    if (age != null && age >= 65) mine.push({ text: 'MAC-awake falls with age alongside MAC, so an older patient needs less to stay unaware as well as still', sourceIds: ['book-miller'], page: 9251 });
    if (ped) mine.push({ text: 'Pediatric patient: the age adjustment above is an adult model anchored at 40 years, so it is not applied here. MAC is highest in infancy and falls through childhood: use a pediatric reference for the age-specific value', sourceIds: ['book-barash'], page: 1409 });
    return { agents, pct, up, down, none, conflict, mine, ped };
  }

  function ventPlan(ctx) {
    const { ibw, bmi, surgery, conds, hasTag, vent, age, ped } = ctx;
    const modes = [
      { id: 'vcv', name: 'Volume control (VCV)', what: 'Delivers a set tidal volume; flow is a square pattern, so peak pressure is higher and inspiratory time shorter', when: 'A dependable default when compliance is stable and you want a guaranteed volume' },
      { id: 'pcv', name: 'Pressure control (PCV)', what: 'Delivers a set inspiratory pressure with a decelerating ramp flow; volume varies with compliance', when: 'Useful when peak pressures are a concern, with a leak, or with an LMA; watch that the volume does not fall when compliance drops' },
      { id: 'pcv_vg', name: 'Pressure control with volume guarantee (PCV-VG)', what: 'Decelerating flow like pressure control, but the machine adjusts pressure breath to breath to hit a set volume', when: 'Combines the lower peak pressure of pressure control with a guaranteed volume; a common default where the machine offers it' },
      { id: 'simv', name: 'SIMV', what: 'Mandatory breaths synchronized with the patient, with spontaneous breaths allowed between, usually paired with pressure support', when: 'Transitioning to spontaneous ventilation, and commonly combined with PCV-VG' },
      { id: 'psv', name: 'Pressure support (PSV)', what: 'Supports each spontaneous breath with a set pressure; the patient sets rate and volume', when: 'Spontaneous ventilation under an LMA, and during emergence' },
      { id: 'psv_pro', name: 'PSV Pro', what: 'Pressure support with an apnoea backup: if the patient stops breathing the machine delivers mandatory breaths, then returns to support when they resume', when: 'Spontaneous ventilation under an LMA or during emergence, when you want support without losing a safety net' },
      { id: 'cpap', name: 'CPAP', what: 'Continuous pressure with no mandatory breaths', when: 'Spontaneous ventilation, preoxygenation and induction in obesity' }
    ];
    const plan = [], adjust = [];
    if (vent) plan.push({ text: 'Tidal volume ' + vent.tvLow + ' to ' + vent.tvHigh + ' mL (6 to 8 mL/kg ' + (ped ? 'actual body weight, since the predicted-weight formulas are adult ones and are not used here' : 'predicted body weight') + '). Low tidal volume without adequate PEEP can worsen atelectrauma', sourceIds: ['young-2019-lpv'] });
    // The adult rate must not be carried down to a child. Tidal volume per kg is similar
    // between children and adults, but minute ventilation is substantially greater because
    // the metabolic rate is higher, so the rate is correspondingly higher. And a newborn's
    // normal PaCO2 sits below the adult range, so the adult CO2 target is wrong for one.
    if (ped) {
      plan.push({ text: 'Rate: do not use the adult 10 to 14 here. Tidal volume per kilogram is similar in children and adults at about 5 to 7 mL/kg, but minute ventilation is substantially greater because the metabolic rate is higher, so the rate has to be higher to match it. Start from the age-band respiratory rate shown in the pediatric vitals above, remembering those are awake spontaneous rates, then titrate to the CO2 target and the chest you can see',
        sourceIds: ['book-nagelhout', 'pals-2020'], pages: { 'book-nagelhout': 1437 } });
      plan.push({ text: (age != null && age < 0.0767)
          ? 'End-tidal CO2 target: a newborn\'s normal arterial CO2 runs lower than an adult\'s, about 30 to 35 mmHg against 35 to 45, so do not aim at the adult range in a neonate'
          : 'End-tidal CO2 target 35 to 45 mmHg, the normal arterial range. Bear in mind a newborn\'s normal runs lower, about 30 to 35, so the adult range is not a target to carry down to a neonate',
        sourceIds: ['book-nagelhout'], page: 1408 });
    } else {
      plan.push({ text: 'Rate 10 to 14 to start, then adjusted to an end-tidal CO2 of 35 to 45 mmHg, which is the normal arterial range. The starting rate is this tool\'s default; the CO2 target is what you actually titrate to',
        sourceIds: ['book-nagelhout'], page: 742 });
    }
    plan.push({ text: 'PEEP 5 cmH2O to start, then individualize. Zero PEEP is not recommended; set PEEP so driving pressure does not rise while tidal volume stays low', sourceIds: ['young-2019-lpv'] });
    plan.push({ text: 'FiO2 about 0.4 after intubation, then the lowest FiO2 that keeps SpO2 at 94% or above. At emergence 0.4 or less may be used', sourceIds: ['young-2019-lpv'] });
    plan.push({ text: 'Watch driving pressure (plateau minus PEEP), plateau pressure and dynamic compliance on every controlled-ventilation case, and keep driving pressure as low as you can', sourceIds: ['young-2019-lpv'] });
    plan.push({ text: 'Recruitment is not automatic: the panel did not reach agreement on doing it routinely after intubation, so decide case by case. Use the ventilator rather than squeezing the bag, the lowest effective pressure for the shortest time, watch blood pressure and SpO2, and re-set PEEP afterwards', sourceIds: ['young-2019-lpv'] });
    if (bmi != null && bmi >= 30) adjust.push({ text: 'Obesity: individualized PEEP matters most here. Position head-up and use noninvasive pressure support or CPAP during induction. Above BMI 35 a recruitment manoeuvre may need pressures up to 50 cmH2O', sourceIds: ['young-2019-lpv'] });
    if (surgery && surgery.laparoscopic) adjust.push({ text: 'Laparoscopy: compliance falls once the abdomen is insufflated, more so in steep Trendelenburg. Expect to adjust PEEP and re-check driving pressure after insufflation and after each position change', sourceIds: ['young-2019-lpv'] });
    if (conds.has('asthma') || conds.has('copd') || hasTag('stiffLungs')) adjust.push({ text: 'Reactive or obstructive lungs: lengthen expiratory time (I:E 1:3 or longer), accept a lower rate, and check for auto-PEEP by watching the expiratory flow return to zero. Auto-PEEP rises with tidal volume and falls with expiratory time, and a standard anesthesia ventilator manometer does not show it', sourceIds: ['book-flood'], page: 1825 });
    if (conds.has('raised_icp')) adjust.push({ text: 'Raised ICP: avoid hypercarbia, which raises cerebral blood volume. Deliberate hyperventilation is a secondary, temporary measure for intracranial hypertension that persists despite first-line treatment, not a routine setting', sourceIds: ['book-nagelhout'], page: 845 });
    if (surgery && (surgery.tags || []).includes('prone')) adjust.push({ text: 'Prone: recheck tidal volume, pressures and tube position once turned. The abdomen must be free to move, or lung compliance, ventilation and oxygenation all suffer', sourceIds: ['book-barash'], page: 3871 });
    if (conds.has('pregnant') || conds.has('pregnant_t2')) adjust.push({ text: 'Pregnancy: functional residual capacity falls about 20% at term while oxygen consumption rises about 20%, so apnea desaturates fast. Closing capacity is unchanged, so the narrowed gap favors small-airway closure and atelectasis supine', sourceIds: ['book-stoelting', 'book-flood'], pages: { 'book-stoelting': 708, 'book-flood': 2735 } });
    if (surgery && (surgery.tags || []).includes('oneLung')) adjust.push({ text: 'One-lung ventilation: drop to 4 to 5 mL/kg of ideal body weight on the dependent lung, hold peak airway pressure under 30 cmH2O, and titrate FiO2 to keep SpO2 above 88%, accepting that weaning off 100% may not be possible. PEEP to the dependent lung, CPAP to the non-dependent lung if oxygenation falls', sourceIds: ['book-barash'], page: 4455 });
    if (ped) adjust.push({ text: 'Child: tidal volume per kilogram is much the same as an adult\'s, about 5 to 7 mL/kg, so use the smallest reliable volume per kg with pressure-limited settings and watch for leak around an uncuffed tube. What differs is minute ventilation, which is substantially greater because the metabolic rate is higher, and the ratio of tidal volume to functional residual capacity is about 5:1 against roughly 1.5:1 in an adult, which is why a child desaturates so quickly once ventilation stops', sourceIds: ['book-nagelhout'], page: 1437 });
    // Which mode to reach for in this case. The tool suggests rather than dictates: most of these
    // cases are run successfully on more than one mode, and the machine you have decides a lot.
    let suggest;
    if (ped) suggest = { mode: 'PCV or PCV-VG', why: 'A small patient with a small tube: a pressure-limited mode protects against the pressure swings a volume mode would deliver through a narrow airway.' };
    else if ((surgery?.tags || []).includes('oneLung')) suggest = { mode: 'PCV-VG, or PCV', why: 'One-lung ventilation on a stiff dependent lung: capping pressure while still holding the volume is exactly the problem these modes solve.' };
    else if (surgery?.laparoscopic || (bmi != null && bmi >= 35)) suggest = { mode: 'PCV-VG', why: 'Compliance will change under you, at insufflation and at every tilt. A volume-guaranteed pressure mode chases that without you re-dialling the volume each time.' };
    else if (conds.has('asthma') || conds.has('copd') || hasTag('stiffLungs')) suggest = { mode: 'PCV or PCV-VG, with a long expiratory time', why: 'Obstruction: the mode matters less than the I:E ratio and leaving time to breathe out. Watch for breath stacking on the flow trace.' };
    else if (ctx.tech === 'mac' || (surgery?.tags || []).includes('superficial')) suggest = { mode: 'PSV or PSV Pro, spontaneous', why: 'A short superficial case with a spontaneously breathing patient: support the breaths rather than take them over.' };
    else suggest = { mode: 'VCV or PCV-VG', why: 'A straightforward case with normal lungs: either is fine, and the unit convention should decide it.' };
    suggest.note = 'A suggestion, not a rule. Check what your machine actually offers and what your preceptor runs.';
    return { modes, plan, adjust, suggest };
  }


  // Surgical antibiotic prophylaxis: ASHP/IDSA/SIS/SHEA.
  function antibioticPlan(weightKg, conds, surgery, durationMin, severity, ped) {
    const out = [];
    const allergy = conds.has('beta_lactam_allergy');
    const heavy = weightKg != null && weightKg >= 120;
    // Prophylaxis is dosed per kilogram in children, not by the adult weight bands. The
    // guideline table gives cefazolin 30 mg/kg, capped at the adult dose, and the cap is
    // what stops a large adolescent being given more than an adult would get.
    const mgPerKg = (perKg, capMg) => {
      if (weightKg == null) return perKg + ' mg/kg';
      const raw = Math.round(perKg * weightKg);
      const capped = capMg != null && raw > capMg;
      return (capped ? capMg : raw) + ' mg (' + perKg + ' mg/kg x ' + r1(weightKg) + ' kg'
        + (capped ? ', capped at the adult dose of ' + capMg + ' mg' : '') + ')';
    };
    const dose = ped
      ? mgPerKg(30, heavy ? 3000 : 2000)
      : (weightKg == null ? '2 g (3 g at 120 kg or more)' : (heavy ? '3 g (120 kg or more)' : '2 g (under 120 kg)'));
    const clinda = ped ? mgPerKg(10, 900) : '900 mg';
    // A reported penicillin allergy is not by itself a reason to skip cefazolin. Cross-reactivity
    // runs about 2%, and 0.7% for cefazolin, whose side chain differs; most reported reactions are
    // rashes. What rules it out is a documented serious reaction, so the plan asks which it was.
    if (!allergy) {
      out.push({ text: 'Cefazolin ' + dose, sourceIds: ['ashp-prophylaxis'] });
    } else if (severity === 'severe') {
      out.push({ text: 'Documented anaphylaxis or a severe T-cell mediated reaction (Stevens-Johnson, toxic epidermal necrolysis): this is the case where cefazolin is off the table. Clindamycin ' + clinda + ' or vancomycin 15 mg/kg, which is per kilogram in adults and children alike, chosen by procedure and your facility list', sourceIds: ['book-miller', 'ashp-prophylaxis'], page: 3993 });
    } else if (severity === 'mild') {
      out.push({ text: 'Reported penicillin allergy that was a rash, or nobody knows: cefazolin ' + dose + ' is still the right prophylaxis. Cross-reactivity is about 2% overall and 0.7% for cefazolin, which has a side chain of its own, and most reported reactions are rashes rather than anaphylaxis', sourceIds: ['book-miller'], page: 3993 });
      out.push({ text: 'If a cephalosporin other than cefazolin is proposed, the risk tracks the R1 side chain: cefotaxime, ceftriaxone, cefpodoxime and cefepime are also low, while the aminocephalosporins, cephalexin, cefadroxil, cefprozil and cefaclor, carry the highest cross-reactivity', sourceIds: ['book-barash'], page: 3739 });
    } else {
      out.push({ text: 'Beta-lactam allergy: find out what actually happened before you drop cefazolin. Without a documented anaphylaxis or severe T-cell mediated reaction, most patients with a reported penicillin allergy can safely have cefazolin for prophylaxis; with one, use clindamycin ' + clinda + ' or vancomycin 15 mg/kg', sourceIds: ['book-miller', 'ashp-prophylaxis'], page: 3993 });
    }
    out.push({ text: 'Give within 60 minutes before incision. Vancomycin and fluoroquinolones need 120 minutes, so start those earlier', sourceIds: ['ashp-prophylaxis'] });
    if (surgery && (surgery.tags || []).includes('extremity')) out.push({ text: 'Tourniquet case: the dose must be in before the tourniquet goes up', sourceIds: ['ashp-prophylaxis'] });
    const redose = (allergy && severity !== 'mild') ? 'clindamycin every 6 hours' : 'cefazolin every 4 hours';
    const longCase = durationMin != null && durationMin >= 240;
    out.push({ text: 'Redose if the case runs past two half-lives of the drug or there is major blood loss: ' + redose + (longCase ? '. This case is scheduled past 4 hours, so plan a redose' : ''), sourceIds: ['ashp-prophylaxis'] });
    out.push({ text: 'Stop after a single dose, or within 24 hours; longer courses are not recommended for prophylaxis', sourceIds: ['ashp-prophylaxis'] });
    out.push({ text: 'Confirm the agent with the surgeon: the right drug depends on the procedure and on local resistance', sourceIds: ['ashp-prophylaxis'] });
    return out;
  }


  // Positioning and nerve protection, by the position this case uses.
  function positionPlan(surgery, bmi) {
    const pos = (surgery && surgery.position) || '';
    const tags = (surgery && surgery.tags) || [];
    const out = [{ text: 'Check and document nerve function in the limbs before and after: a focused preoperative assessment can identify patients at higher risk, and a simple postoperative check catches a neuropathy early', sourceIds: ['asa-neuropathy'] }];
    out.push({ text: 'Supine with the arm on an armboard: keep abduction to 90 degrees or less, and position the arm so pressure is off the ulnar groove at the elbow. Prone patients may tolerate more than 90 degrees comfortably', sourceIds: ['asa-neuropathy'] });
    out.push({ text: 'Pad the pressure points and keep the patient off hard surfaces and supports that press on a nerve', sourceIds: ['asa-neuropathy'] });
    if (/lithotomy/i.test(pos)) out.push({ text: 'Lithotomy: protect the common peroneal nerve at the fibular head, limit hip flexion and abduction, and keep the time in stirrups as short as possible because of compartment syndrome risk', sourceIds: ['asa-neuropathy'] });
    if (/prone/i.test(pos) || tags.includes('prone')) out.push({ text: 'Prone: pad to protect peripheral nerves, bony prominences and the eyes, and check the eyes regularly. Keep the abdomen free, which both protects lung compliance and keeps venous pressure, and so surgical blood loss, down. Neck neutral; pad the breasts, genitals, knees and feet', sourceIds: ['book-barash'], page: 4357 });
    if (/lateral/i.test(pos)) out.push({ text: 'Lateral: the axillary roll goes between the chest wall and the table just caudal to the dependent axilla, never in the axilla, to take the weight of the thorax off the dependent shoulder. Flex the dependent leg and pad between the knees, keep the head neutral so the brachial plexus is not stretched, check the dependent ear and eye regularly, and watch the pulse oximeter on the dependent arm, since a low reading or a low blood pressure there can be the first sign of axillary compression. Neither arm past 90 degrees of abduction', sourceIds: ['book-miller'], pages: { 'book-miller': 4411 } });
    if (/beach chair/i.test(pos) || tags.includes('beachChair')) out.push({ text: 'Beach chair: a cuff on the arm reads higher than the pressure at the brain. Every 10 cm of height costs about 7.5 mmHg, and the arm sits roughly 20 cm below the circle of Willis sitting up, so the brain is seeing about 15 mmHg less than the number on the screen. Correct for it or measure at head level, keep the head neutral, and think twice before deliberate hypotension here', sourceIds: ['book-miller'], page: 9160 });
    if (/trendelenburg/i.test(pos)) out.push({ text: 'Steep Trendelenburg: brachial plexus injury is particularly associated with shoulder braces here. Placed medially they compress the proximal roots; placed laterally they stretch the plexus by pushing the shoulders against the thorax. Head midline, arms at the sides, elbows mildly flexed, forearms supinated, no pressure on the shoulders or axilla. Watch for facial, airway and conjunctival edema before extubating', sourceIds: ['book-miller'], page: 4446 });
    if (/neck extended/i.test(pos)) out.push({ text: 'Neck extended: support the head, and in anyone with cervical disease check awake that the position is tolerable before you induce. If the cervical spine is uncleared, manual in-line stabilization, not traction, is the standard throughout intubation; the front of the collar comes off for mouth opening, accepting a slightly slower intubation and a worse view in exchange', sourceIds: ['book-miller'], page: 9303 });
    if (bmi != null && bmi >= 40) out.push({ text: 'High BMI: more padding and more hands for the transfer. Check the table weight limit before the patient is on it, since a specially designed table, or two standard tables, may be needed',
      sourceIds: ['book-barash'], page: 3870 });
    out.push({ text: 'Worth knowing: there is no direct evidence that positioning or padding alone prevents perioperative neuropathy, so document the pre- and postoperative nerve check rather than relying on padding to have settled it', sourceIds: ['asa-neuropathy'] });
    return { position: pos || 'not set', points: out };
  }

  // Temperature, transfusion and PACU handover.

  // What the abdomen does to the patient once it is insufflated, and what to do about it.
  function pneumoperitoneum(ctx) {
    if (!ctx.lap) return null;
    const steep = ctx.steepTrend;
    const expect = [
      { text: 'Pressure goes up and stays up: mean arterial pressure, systemic vascular resistance and heart rate all rise and hold for the length of the insufflation, from compression of the abdominal vessels plus vasopressin and renin release. This happens at 12 mmHg as much as at 20, so a low-pressure technique does not spare you it', sourceIds: ['book-nagelhout'], page: 942 },
      { text: 'Stroke volume falls, every time. The cause is reduced venous return rather than any failure of the heart itself, and whether cardiac output follows it down depends on volume status, the ventilation and the position', sourceIds: ['book-nagelhout'], page: 942 },
      { text: 'Lungs get stiffer: the raised abdominal pressure pushes the diaphragm cephalad and drops FVC, FEV1 and FRC, which creates atelectasis and makes ventilation harder', sourceIds: ['book-nagelhout'], page: 943 },
      { text: 'CO2 climbs. It is absorbed across the peritoneal serosa, so at a fixed minute ventilation the PaCO2 and end-tidal CO2 both rise. The acidosis that follows is respiratory, not metabolic', sourceIds: ['book-nagelhout'], page: 943 }
    ];
    const treat = [
      { text: 'Raise minute ventilation to meet the CO2 rather than waiting it out: unless minute ventilation goes up, the CO2 keeps rising', sourceIds: ['book-nagelhout'], page: 943 },
      { text: 'Re-check compliance, PEEP and driving pressure after insufflation and again after every position change, not just once at the start', sourceIds: ['young-2019-lpv'] },
      { text: 'Watch for a sudden bradycardia as the abdomen is being blown up: the peritoneal stretch at that moment can set off a vagal response. Ask the surgeon to let the gas down, and have an antimuscarinic ready', sourceIds: ['book-nagelhout'], page: 942 },
      { text: 'An older patient, or one with real cardiac disease, shows an exaggerated hemodynamic response to the same insufflation that a young healthy patient tolerates', sourceIds: ['book-nagelhout'], page: 942 }
    ];
    if (ctx.cardiac) treat.push({ text: 'Hypercarbia can set off dysrhythmias, and those are tolerated worst by exactly the patients who already have heart or lung disease', sourceIds: ['book-nagelhout'], page: 943 });
    if (steep) treat.push({ text: 'Steep head-down adds its own problems on top: raised intraocular pressure with the risk of corneal abrasion and ischemic optic neuropathy, and laryngeal and facial edema that can show up as respiratory distress after extubation. Check for a cuff leak before you pull the tube on a long steep case', sourceIds: ['book-nagelhout'], page: 896 });
    const emphysema = { text: 'If subcutaneous emphysema appears, stop nitrous oxide because it enlarges the pocket, go to 100% oxygen, look for a pneumothorax, raise minute ventilation for the hypercarbia, reassess compliance, and check the airway for compression before extubating. It is likelier past about 3.5 hours or with an end-tidal CO2 over 50', sourceIds: ['book-nagelhout'], page: 943 };
    return { expect, treat, emphysema };
  }

  function periopExtras(ctx) {
    const temp = [
      { text: 'Measure temperature whenever a clinically significant change is intended, expected or suspected, and use active warming to hold normothermia unless it is contraindicated', sourceIds: ['aana-standards'] },
      { text: 'Forced-air warming plus warmed IV fluids for anything beyond a short case. Prewarming before induction is what actually prevents redistribution hypothermia, since the first drop comes from heat moving core to periphery, not from heat lost to the room', sourceIds: ['book-ehrenwerth'], page: 305 }
    ];
    if (ctx.ped) temp.push({ text: 'A neonate goes hypothermic under general anesthesia far faster than an adult: large surface area for its mass, thin subcutaneous fat, and little capacity to generate heat. It cannot shiver to fix it either, relying instead on nonshivering thermogenesis in brown fat. So raise the room temperature before they arrive, warm the fluids and cover the head', sourceIds: ['book-flood'], page: 2702 });
    const transfusion = [
      { text: ctx.abl != null ? 'Allowable loss is about ' + ctx.abl + ' mL to the trigger used here; past that, start replacing. The formula is estimated blood volume times starting hematocrit minus target, over starting hematocrit, with the target usually 20 to 25%, though preterm and term newborns, cyanotic congenital disease, sickle cell and the critically ill want it higher. Loss up to that point is replaced with crystalloid at about 3 to 1' : 'Enter hemoglobin to estimate allowable blood loss', sourceIds: ['book-barash'], page: 3759 },
      { text: 'Type and screen for most cases; crossmatch when the expected loss is large or the patient is already anemic. Which is which is set by your hospital\u2019s maximum surgical blood order schedule, and that schedule is unique to each hospital, so check the local one rather than assuming', sourceIds: ['book-miller'], page: 6613 },
      { text: 'Large loss: call for the massive transfusion protocol rather than ordering unit by unit, so platelets, plasma and red cells arrive in a balanced ratio instead of red cells alone, which perpetuates dilutional coagulopathy. Warm everything and watch ionized calcium and potassium', sourceIds: ['book-barash'], page: 1303 }
    ];
    const dilutions = [
      { text: 'Phenylephrine: label dose 40 to 100 mcg; commonly diluted to 100 mcg/mL', sourceIds: ['nagelhout-vasoactive'] },
      { text: 'Ephedrine: diluted to 5 or 10 mg/mL', sourceIds: ['nagelhout-vasoactive'] },
      { text: 'Epinephrine: 10 to 100 mcg bolus doses; the cardiac-arrest ampoule is 1 mg in 10 mL (100 mcg/mL), so dilute again for a pressor bolus', sourceIds: ['nagelhout-vasoactive'] },
      { text: 'Calcium chloride: 500 to 1000 mg of the 10% solution, pushed through a large vein or a central line', sourceIds: ['nagelhout-vasoactive'] },
      { text: 'Check every concentration against your own facility standard before you draw it up: these differ between hospitals', sourceIds: ['tool-cutoff'] }
    ];
    const routine = [
      { text: 'DVT prophylaxis: confirm what the surgeon has ordered, when the last anticoagulant dose was given, and whether it changes your regional plan', sourceIds: ['asra-anticoag'] },
      { text: 'Glucose: the usual perioperative target is 80 to 180 mg/dL; check on arrival and periodically in anyone on insulin or with poorly controlled diabetes', sourceIds: ['ada-hospital'] }
    ];
    const handoff = [
      { text: 'Hand over in a set order: who the patient is and what was done, airway and how it went, drugs given with times (opioids, antiemetics, relaxant and reversal, antibiotics and the next dose due), fluids in and out with blood loss, hemodynamics and any events, pain and PONV plan, lines and drains, and what you want watched', sourceIds: ['aana-standards'] },
      { text: 'Stay with the patient until another anesthesia professional or the recovery nurse has accepted care, and say so out loud', sourceIds: ['aana-standards'] }
    ];
    return { temp, transfusion, dilutions, routine, handoff };
  }


  // Cross-check: home medication or condition against a drug that is actually in this plan.
  const INTERACTIONS = [
    // Prolonged QT: the drugs most often stacked onto it are the ones on this tray. Miller names
    // them and gives the torsades treatment, so each pairing cites the same page.
    { cond: 'long_qt', drug: 'ondansetron', level: 'caution', text: 'Prolonged QT with ondansetron: 5-HT3 antagonists are the QT-prolonging drugs most often given in PACU. Weigh a different antiemetic class, and have magnesium 1 to 2 g IV ready for torsades.', src: ['book-miller'], page: 11503 },
    { cond: 'long_qt', drug: 'granisetron', level: 'caution', text: 'Prolonged QT with granisetron: every first-generation 5-HT3 antagonist may prolong the QTc, which is why intravenous dolasetron was withdrawn, so granisetron is not a safer substitute for ondansetron here. Weigh a different antiemetic class, and have magnesium 1 to 2 g IV ready for torsades.', src: ['book-nagelhout'], page: 260 },
    { cond: 'long_qt', drug: 'droperidol', level: 'avoid', text: 'Prolonged QT with droperidol: named among the commonest QT-prolonging drugs given perioperatively. Pick another antiemetic class; if it is used anyway, monitor the ECG and keep magnesium to hand.', src: ['book-miller'], page: 11503 },
    { cond: 'long_qt', drug: 'haloperidol', level: 'avoid', text: 'Prolonged QT with haloperidol: named among the commonest QT-prolonging drugs given perioperatively. Pick another antiemetic class.', src: ['book-miller'], page: 11503 },
    { cond: 'long_qt', drug: 'albuterol', level: 'caution', text: 'Prolonged QT with albuterol: listed among the QT-prolonging drugs commonly given perioperatively. Still treat real bronchospasm, but do not give it reflexively.', src: ['book-miller'], page: 11503 },
    { med: 'amiodarone', drug: 'ondansetron', level: 'caution', text: 'Amiodarone with ondansetron: both prolong the QT, and amiodarone clears over weeks, so the home dose is still working. Consider a different antiemetic class.', src: ['book-miller'], page: 11503 },
    { med: 'methadone', drug: 'ondansetron', level: 'caution', text: 'Methadone with ondansetron: both prolong the QT. Consider a different antiemetic class, and keep the methadone going to avoid withdrawal.', src: ['book-miller'], page: 11503 },
    // The denervated heart answers direct agonists only.
    { cond: 'heart_transplant', drug: 'atropine', level: 'avoid', text: 'Transplanted heart with atropine: the heart is denervated, so atropine will not change the rate at all. For bradycardia reach for a direct beta agonist, isoproterenol or epinephrine.', src: ['book-stoelting'], page: 229 },
    { cond: 'heart_transplant', drug: 'ephedrine', level: 'caution', text: 'Transplanted heart with ephedrine: an indirect agonist has a blunted effect on a denervated heart. Direct agents, epinephrine, isoproterenol and dobutamine, behave normally.', src: ['book-stoelting'], page: 120 },
    // Lithium prolongs both kinds of block.
    { med: 'lithium', drug: 'rocuronium', level: 'caution', text: 'Lithium with a nondepolarizer: lithium may prolong the block. Use a twitch monitor and confirm full reversal rather than dosing by the clock.', src: ['book-stoelting', 'book-jaffe'], page: 635 },
    { med: 'lithium', drug: 'succinylcholine', level: 'caution', text: 'Lithium with succinylcholine: the duration of a depolarizing block may also be prolonged in the presence of lithium.', src: ['book-stoelting'], page: 635 },
    // Potassium stacking: the home drugs that hold potassium in, then the drug that pushes it out.
    { med: ['acei_arb', 'diuretic'], drug: 'succinylcholine', level: 'caution', text: 'Drugs that inhibit the renin-angiotensin-aldosterone system, and potassium-sparing diuretics, raise total body potassium, while succinylcholine shifts potassium out of cells on top of that. Check a recent potassium before you give it.', src: ['book-stoelting'], page: 414 },
    { cond: 'alpha_gal', drug: 'haloperidol', level: 'caution', text: 'Alpha-gal with haloperidol: the injection has been reported among perioperative drugs carrying alpha-gal, through animal-derived lactic acid. Verify the product or choose another antiemetic class.', src: ['ags-apsf'] },
    { cond: 'alpha_gal', drug: 'hydromorphone', level: 'caution', text: 'Alpha-gal with hydromorphone: the injection appears on reported alpha-gal lists because the source of its lactic acid is not always clear. Verify the product or pick another opioid.', src: ['ags-apsf'] },
    { cond: 'alpha_gal', drug: 'acetaminophen', level: 'caution', text: 'Alpha-gal with acetaminophen: tablets have been reported to contain alpha-gal through gelatin and magnesium stearate. The IV form avoids the tablet excipients, but check the specific product.', src: ['ags-apsf'] },
    { med: 'ccb', drug: 'dantrolene', level: 'avoid', text: 'Calcium channel blocker with dantrolene: the combination can worsen hyperkalemia badly enough to cause cardiac arrest, and a calcium channel blocker also raises intracellular calcium in skeletal muscle, which aggravates malignant hyperthermia physiology. Do not reach for one to treat the tachycardia of an MH crisis.', src: ['book-stoelting'], page: 528 },
    { med: 'anticonvulsant', drug: 'rocuronium', level: 'caution', text: 'Chronic anticonvulsants induce liver enzymes and produce resistance to nondepolarizing relaxants, so the usual dose may underdeliver and the block may wear off faster than you expect. Monitor quantitatively rather than dosing by the clock.', src: ['book-nagelhout'], page: 843 },
    { med: 'maoi', drug: 'ephedrine', level: 'avoid', text: 'MAOI with an indirect vasopressor: ephedrine releases stored catecholamines and can cause a hypertensive crisis. Use small doses of a direct agent such as phenylephrine instead.', src: ['psychotropics-2021'] },
    { med: 'maoi', drug: 'hydromorphone', level: 'caution', text: 'MAOI with an opioid: never give meperidine, and treat other serotonergic opioids with caution. Titrate slowly and watch for serotonin toxicity.', src: ['psychotropics-2021'] },
    { med: 'maoi', drug: 'ondansetron', level: 'caution', text: 'MAOI with a serotonergic antiemetic: ondansetron adds serotonergic load. Watch for serotonin toxicity, and avoid methylene blue entirely.', src: ['psychotropics-2021'] },
    { med: ['ssri', 'snri'], drug: 'ondansetron', level: 'caution', text: 'SSRI or SNRI with ondansetron: both are serotonergic. The bigger risks are methylene blue, meperidine, tramadol and linezolid.', src: ['psychotropics-2021'] },
    { med: ['ssri', 'snri'], drug: 'ketorolac', level: 'caution', text: 'SSRI or SNRI with an NSAID: both impair platelet function, so bleeding risk rises.', src: ['psychotropics-2021'] },
    { med: 'beta_blocker', drug: 'esmolol', level: 'caution', text: 'Already beta blocked: expect an additive effect and more bradycardia from a further beta blocker. If hypotension turns refractory, glucagon is the classic rescue.', src: ['aha-acc-periop'] },
    { med: 'beta_blocker', drug: 'labetalol', level: 'caution', text: 'Already beta blocked: additive bradycardia and hypotension.', src: ['aha-acc-periop'] },
    { med: 'beta_blocker', drug: 'dexmedetomidine', level: 'caution', text: 'Beta blocker with dexmedetomidine: both slow the heart. Watch the rate closely during the load.', src: ['label-dexmedetomidine'] },
    { med: 'clonidine', drug: 'dexmedetomidine', level: 'caution', text: 'Clonidine with dexmedetomidine: both are alpha-2 agonists, so sedation, bradycardia and hypotension add up.', src: ['psychotropics-2021'] },
    { med: 'acei_arb', drug: 'phenylephrine', level: 'caution', text: 'ACE inhibitor or ARB on board: hypotension after induction can resist the usual pressors. Vasopressin is the usual next step.', src: ['aha-acc-periop'] },
    { med: 'chronic_opioid', drug: 'fentanyl', level: 'caution', text: 'Opioid tolerant: expect higher requirements than the card shows, and lean on the multimodal and regional plan rather than opioid alone.', src: ['asra-buprenorphine'] },
    { med: 'buprenorphine', drug: 'fentanyl', level: 'caution', text: 'On buprenorphine: full agonists still work but may need higher doses. Do not stop the buprenorphine; add multimodal and regional analgesia.', src: ['asra-buprenorphine'] },
    { med: 'glp1', drug: 'succinylcholine', level: 'caution', text: 'GLP-1 agonist with a rapid sequence plan: retained gastric contents are the reason for the RSI. Consider gastric ultrasound first if the case can wait.', src: ['glp1-multisociety'] },
    { cond: 'myasthenia', drug: 'rocuronium', level: 'caution', text: 'Myasthenia gravis: markedly sensitive to nondepolarizing relaxants, because the chronic pyridostigmine or neostigmine that treats it downregulates the receptors, so the fewer that remain are blocked easily. Reduce the dose, monitor quantitatively, and plan sugammadex for reversal. Volatile agents compound it: skeletal muscle relaxation from a volatile is about 40% greater in myasthenia, and rocuronium or cisatracurium requirements fall 30 to 40% under isoflurane, desflurane or sevoflurane.', src: ['book-barash'], page: 1603 },
    { cond: 'myasthenia', drug: 'succinylcholine', level: 'caution', text: 'Myasthenia gravis: the same receptor downregulation makes these patients extremely resistant to succinylcholine, since more agonist on an already heavily agonized receptor pool achieves less. The usual dose may simply not work.', src: ['book-barash'], page: 1603 },
    { cond: 'pseudocholinesterase', drug: 'succinylcholine', level: 'avoid', text: 'Butyrylcholinesterase deficiency: how prolonged depends on which variant. Heterozygous atypical, about 1 in 480, runs 50 to 100% longer; homozygous atypical, about 1 in 3200, goes to 4 to 8 hours. The dibucaine number tells you the quality of the enzyme, not how much of it there is: 70 to 80 is typical, 50 to 60 heterozygous, 20 to 30 homozygous. Use rocuronium with sugammadex instead, and if it has already been given, keep them sedated and ventilated until the twitches come back.', src: ['book-flood'], page: 1050 },
    { cond: 'parkinsons', drug: 'metoclopramide', level: 'avoid', text: "Parkinson's disease: dopamine receptor antagonist antiemetics can worsen the symptoms. Trimethobenzamide acts on the chemoreceptor trigger zone without dopaminergic action, and domperidone barely crosses the blood-brain barrier, so either is a safer choice than metoclopramide here.", src: ['book-flood'], page: 1147 },
    { cond: 'parkinsons', drug: 'haloperidol', level: 'avoid', text: "Parkinson's disease: avoid butyrophenones and other dopamine antagonists.", src: ['ponv-5'] },
    // Worth being precise here, because the usual teaching overshoots: systemic anticholinergics at
    // clinical doses are safe in glaucoma, and atropine has no effect on IOP in either type. Barely
    // any of a parenteral dose reaches the eye. Scopolamine is the specific exception.
    { cond: 'glaucoma', drug: 'scopolamine', level: 'avoid', text: 'Closed-angle glaucoma: scopolamine is the anticholinergic to leave out, being markedly more mydriatic than atropine. Atropine and glycopyrrolate at clinical doses are fine, and atropine has no measurable effect on intraocular pressure in open- or closed-angle disease, so do not withhold them here.', src: ['book-barash'], page: 4143 }
  ];
  // Preoperative platelet targets, Miller Table 29.32. The platelet box was collected but never
  // read, so a student could type 40 and the plan would say nothing about the neuraxial.
  const PLATELET_TARGETS = [
    { id: 'neuro', k: 100, label: 'neurosurgical procedures' },
    { id: 'eye_post', k: 100, label: 'posterior ophthalmic surgery' },
    { id: 'neuraxial', k: 100, label: 'neuraxial anesthesia' },
    { id: 'neuraxial_ob', k: 70, label: 'obstetric neuraxial anesthesia' },
    { id: 'major', k: 50, label: 'major surgery' },
    { id: 'bronch', k: 50, label: 'bronchoscopy' },
    { id: 'cvl', k: 20, label: 'central venous line placement' },
  ];
  function plateletCheck(pltK, tech, surgery, conds) {
    if (pltK == null || !isFinite(pltK)) return null;
    const tags = (surgery && surgery.tags) || [];
    // 'regional_option' is how the tool raises neuraxial for extremity and TURP cases, so it
    // counts here too; the target below is the neuraxial one and is worded as conditional there.
    const NEURAXIAL_IDS = ['spinal', 'epidural', 'cse', 'neuraxial', 'neuraxial_ob', 'regional', 'regional_option'];
    const ids = tech ? [tech.chosen && tech.chosen.id, tech.backup && tech.backup.id,
      ...(tech.alternatives || []).map(a => a.id)].filter(Boolean) : [];
    const neuraxial = ids.some(id => NEURAXIAL_IDS.includes(id));
    const definite = ids.some(id => ['spinal', 'epidural', 'cse', 'neuraxial', 'neuraxial_ob'].includes(id));
    const ob = tags.includes('obstetric') || conds.has('pregnant') || conds.has('pregnant_t2');
    const out = [];
    // Thrombocytopenia starts below 150.
    if (pltK < 150) out.push({ level: pltK < 50 ? 'avoid' : 'caution',
      text: 'Platelets ' + pltK + 'K: thrombocytopenia starts below 150K. Above 50K is enough for most surgery; spinal and intracranial procedures and neuraxial anesthesia want above 100K.',
      sourceIds: ['book-miller'], page: 4344 });
    if (neuraxial) {
      const target = ob ? 70 : 100;
      const lead = definite ? '' : 'If you go neuraxial here: ';
      if (pltK < target) out.push({ level: 'avoid',
        text: lead + 'platelets ' + pltK + 'K against a target of ' + target + 'K for ' + (ob ? 'obstetric ' : '') + 'neuraxial anesthesia. Discuss with your preceptor before siting a block, and have a general anesthetic planned.',
        sourceIds: ['book-miller'], page: 4346 });
      else out.push({ level: 'consider',
        text: lead + 'platelets ' + pltK + 'K clears the ' + target + 'K target for ' + (ob ? 'obstetric ' : '') + 'neuraxial anesthesia.',
        sourceIds: ['book-miller'], page: 4346 });
    }
    if (tags.includes('neuro') && pltK < 100) out.push({ level: 'avoid',
      text: 'Platelets ' + pltK + 'K against the 100K target for neurosurgical procedures.',
      sourceIds: ['book-miller'], page: 4346 });
    if (conds.has('thrombocytopenia')) out.push({ level: 'consider',
      text: 'Transfusing platelets in a consumptive process, DIC, TTP or heparin-induced thrombocytopenia, can cause thrombotic complications, so give them with caution there. They are not withheld from a patient who is actually bleeding.',
      sourceIds: ['book-miller'], page: 4345 });
    return out.length ? out : null;
  }

  function interactionCheck(meds, conds, drugs) {
    const inPlan = new Set(drugs.map(d => d.drugId));
    const seen = new Set(), out = [];
    for (const r of INTERACTIONS) {
      if (!inPlan.has(r.drug)) continue;
      if (r.med && ![].concat(r.med).some(m => meds.has(m))) continue;
      if (r.cond && !conds.has(r.cond)) continue;
      const key = [].concat(r.med || r.cond).join(',') + '|' + r.drug;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ level: r.level, text: r.text, sourceIds: r.src, page: r.page || null });
    }
    return out.sort((a, b) => (a.level === 'avoid' ? 0 : 1) - (b.level === 'avoid' ? 0 : 1));
  }


  // Adult regional options, suggested by the procedure. Volumes are typical adult ranges; the
  // max dose cards and the LAST card still govern the total local anesthetic load.
  const ADULT_BLOCKS = {
    shoulder_arthroscopy: [['Interscalene brachial plexus', 'Covers the shoulder and proximal humerus. Expect phrenic nerve palsy, so think twice in severe lung disease; hoarseness and Horner syndrome are common and benign.']],
    hand_wrist: [['Supraclavicular, infraclavicular or axillary brachial plexus', 'Choose by the level of surgery; supraclavicular carries a pneumothorax risk, infraclavicular and axillary do not.']],
    av_fistula: [['Supraclavicular or infraclavicular brachial plexus', 'Also vasodilates the arm, which may help fistula flow.']],
    tka: [['Adductor canal', 'Spares quadriceps strength better than a femoral block, so the patient can still mobilize.'], ['IPACK', 'Adds posterior knee coverage without motor block.']],
    acl: [['Adductor canal', 'Spares quadriceps strength.']],
    knee_arthroscopy: [['Adductor canal', 'Spares quadriceps strength.']],
    tha: [['PENG or fascia iliaca', 'Hip analgesia; PENG spares quadriceps better than fascia iliaca.']],
    hip_hemi: [['PENG or fascia iliaca', 'Useful before positioning for the spinal, which is often the kindest thing you do for a hip fracture.']],
    hip_orif: [['PENG or fascia iliaca', 'Give it before positioning for the spinal.']],
    ankle_orif: [['Popliteal sciatic plus saphenous', 'Covers the foot and ankle; add saphenous for the medial ankle.']],
    ex_lap: [['Epidural, or bilateral TAP or erector spinae', 'Epidural for an open abdomen in an ERAS pathway; plane blocks where an epidural is unsuitable.']],
    whipple: [['Epidural, or bilateral erector spinae', 'Long open abdominal case: epidural is the ERAS standard where coagulation allows.']],
    colectomy: [['Epidural, or bilateral TAP', 'TAP covers the abdominal wall only, not visceral pain.']],
    open_hernia: [['Transversus abdominis plane or ilioinguinal/iliohypogastric', 'Often enough for an open inguinal hernia with sedation.']],
    cesarean: [['Spinal, plus TAP or quadratus lumborum if no neuraxial morphine', 'Neuraxial morphine remains the mainstay; add a plane block if it was not given.']],
    mastectomy: [['PECS I and II, or erector spinae', 'Covers the chest wall and axilla.']],
    thoracotomy: [['Thoracic epidural, paravertebral or erector spinae', 'Paravertebral matches epidural analgesia with fewer hemodynamic effects.']],
    vats: [['Paravertebral, erector spinae or serratus anterior', 'Enough for most thoracoscopic ports.']],
    nephrectomy: [['Erector spinae or quadratus lumborum', 'Flank coverage.']],
    lumbar_fusion: [['Erector spinae', 'Bilateral at the operated level.']]
  };
  function adultBlocks(surgeryId, conds, meds, ped) {
    if (ped || !surgeryId) return null;
    const rows = ADULT_BLOCKS[surgeryId];
    if (!rows) return null;
    const cautions = [];
    const ANTITHROMBOTIC = ['apixaban', 'rivaroxaban', 'edoxaban', 'dabigatran', 'warfarin', 'aspirin', 'p2y12'];
    if (ANTITHROMBOTIC.some(m => meds.has(m)))
      cautions.push({ text: 'On an anticoagulant or antiplatelet: check the ASRA interval for this drug before any neuraxial or deep block, and prefer a superficial, compressible site if the timing does not work', sourceIds: ['asra-anticoag'] });
    if (conds.has('pulm_htn') || conds.has('copd') || conds.has('home_o2'))
      cautions.push({ text: 'Limited respiratory reserve: interscalene block has a well-documented risk of phrenic nerve block, and the resulting hemidiaphragmatic paralysis is most likely to cause real respiratory compromise in exactly these patients, obesity and moderate to severe obstructive disease. Pick a lower-volume or more distal approach', sourceIds: ['book-miller'], page: 6223 });
    cautions.push({ text: 'Count every block toward the total local anesthetic dose, including any infiltration and any lidocaine infusion, and keep the LAST card and lipid emulsion to hand', sourceIds: ['asra-last'] });
    return { options: rows.map(([name, note]) => ({ name, note })), cautions };
  }


  // Preceptor-style questions generated from the plan that was actually built.
  function quizFromPlan(p, input) {
    const q = [], add = (ask, answer, why) => q.push({ ask, answer, why: why || '' });
    const t = p.technique;
    add('What is your anesthetic plan for this case, and why?',
        t.chosen.label + '. ' + t.chosen.why,
        'Backup: ' + t.backup.label + '. ' + t.backup.why);
    add('What ASA class is this patient, and what drives it?',
        p.asa.label,
        p.asa.reasons.length ? p.asa.reasons.map(r => 'ASA ' + r.asa + ': ' + r.why).join('; ') : 'Nothing in the history raises it above ASA I.');
    add('How difficult do you expect this airway to be, and what is your backup?',
        'Predicted ' + p.airway.level + ' (LEMON ' + p.airway.lemon + ', MOANS ' + p.airway.moans + ', RODS ' + p.airway.rods + ', SMART ' + p.airway.smart + ')',
        p.airwayPlan.map(x => typeof x === 'string' ? x : x.text).join(' '));
    const ind = p.drugs.find(d => d.role === 'Induction' && d.recommended) || p.drugs.find(d => d.role === 'Induction');
    if (ind) add('What are you inducing with, at what dose, and why that drug?',
        ind.name + ' ' + ind.dose.text + (ind.dose.basis ? ' (' + ind.dose.basis + ')' : ''), ind.why);
    if (p.ventilation) {
      const dp = p.ventilation.plan.find(x => /driving pressure/.test(x.text));
      add('How will you ventilate this patient?',
          p.ventilation.plan.slice(0, 3).map(x => x.text).join(' '),
          (dp ? dp.text + ' ' : '') + p.ventilation.adjust.map(x => x.text).join(' '));
    }
    if (p.flags.length) add('What are the main risks here, and what are you doing about each?',
        p.flags.map(f => f.text).join(' '), 'These came from the history and the procedure.');
    if (p.interactions.length) add('Does anything this patient takes interact with your plan?',
        p.interactions.map(x => x.text).join(' '), 'Each pairs a home medication or condition with a drug in this plan.');
    add('What is your PONV plan, and why that many agents?',
        'Apfel ' + p.calc.apfel + ' of 4 (about ' + p.calc.apfelRisk + '%). ' + (p.drugs.filter(d => d.role === 'PONV' && d.recommended).map(d => d.name + ' ' + d.dose.text).join(', ') || 'none chosen'),
        'The fifth consensus guideline sets two interventions as the minimum at any risk level, and rescue should use a different class.');
    add('What antibiotic, what dose, and when?',
        p.antibiotics[0].text, p.antibiotics.slice(1).map(x => x.text).join(' '));
    add('How are you positioning, and which nerves are you protecting?',
        p.positioning.position, p.positioning.points.map(x => x.text).join(' '));
    const rel = (p.crises || []).filter(c => c.relevant);
    if (rel.length) add('Which emergency is most likely in this case, and what are the first three steps?',
        rel.map(c => c.name).join(', '), rel.map(c => c.name + ': ' + c.steps.slice(0, 3).join(' ')).join(' | '));
    if (p.physiology.length) add('Explain the physiology behind one of this patient\'s problems.',
        p.physiology[0].label, p.physiology[0].patho + '. So: ' + p.physiology[0].so + '.');
    return q;
  }

  function buildPlan(input, data, now = new Date()) {
    const m = C.toMetric(input);
    const sex = input.sex;
    const ageRaw = C.num(input.age);
    const age = ageRaw == null ? null : (input.ageUnit === 'months' ? ageRaw / 12 : ageRaw);
    const ped = C.isPed(age);
    const ageLabel = age == null ? null : (age < 1 ? Math.round(age * 12) + ' month' + (Math.round(age * 12) === 1 ? '' : 's') : Math.round(age * 10) / 10 + (age < 2 ? ' year' : ' years'));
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
    if ((surgery?.tags || []).includes('obstetric') && !aspirationWhy.some(w => /pregnan/i.test(w))) aspirationWhy.push('obstetric procedure, so treat as a full stomach');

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
    // Adult-only on purpose. The flags that hang off this talk about dosing on lean weight,
    // and the engine collapses lean and ideal weight onto actual weight for anyone it counts
    // as pediatric, so firing it on a child's plan would advise a weight basis the plan does
    // not use. check-ped-leakage catches exactly that, and did.
    ctx.obese = b != null && b >= 30 && !(age != null && age < 18);
    ctx.ageOver60 = age != null && age > 60;
    ctx.ageOver65 = age != null && age >= 65;
    ctx.obstetric = !!surgery?.tags?.includes('obstetric');
    const airway = airwayScore(input, ctx);
    ctx.airwayHigh = airway.level === 'high';
    ctx.airwayModerate = airway.level === 'moderate';

    const asa = asaSuggest(input, data, b, age);
    if (input.asaOverride) {
      asa.overridden = true;
      // The override used to set only the label, so a plan could print ASA III while every
      // dose was still computed from the suggested class: propofolReduced below and anything
      // else reading asa.asa never saw it. Set the number too.
      const n = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6 }[String(input.asaOverride).toUpperCase()]
        || parseInt(input.asaOverride, 10);
      if (n >= 1 && n <= 6) asa.asa = n;
      // Print the numeral the same way the suggested label does, so an overridden plan does
      // not read "ASA 3" where an unoverridden one reads "ASA III".
      asa.label = 'ASA ' + (n >= 1 && n <= 6 ? ['', 'I', 'II', 'III', 'IV', 'V', 'VI'][n] : input.asaOverride)
        + (input.emergency ? 'E' : '');
    }
    const tech = technique(input, ctx, surgery);

    const efVal = C.num(input.ef);
    ctx.hemoRisk = conds.has('severe_valve') || conds.has('sepsis') || conds.has('ischemia_ongoing') || (conds.has('chf') && efVal != null && efVal < 30);
    ctx.septicRisk = conds.has('sepsis');
    ctx.propofolReduced = (age != null && age >= 65) || asa.asa >= 3;
    ctx.ketorolacReduced = (age != null && age >= 65) || (m.weightKg != null && m.weightKg < 50) || conds.has('ckd') || conds.has('esrd_dialysis') || conds.has('esrd_no_dialysis');
    ctx.neuraxialTechnique = ['regional', 'neuraxial_ob'].includes(tech.chosen.id);
    const f = facts(input, data, ctx);
    const srcById = Object.fromEntries(data.sources.map(s => [s.id, s]));
    const flags = data.rules.filter(rule => test(rule.when, f)).map(rule => ({
      // A rule may carry pedText for a child, where the adult wording names criteria that
      // cannot apply to one (an adult OSA screen, an age cutoff) or advice that does not
      // (dosing by lean body weight, which this tool does not compute for a child).
      id: rule.id, level: rule.then.level,
      text: (ped && rule.then.pedText) ? rule.then.pedText : rule.then.text,
      sourceIds: rule.sourceIds, pages: rule.pages || null,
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
    const ebvKg = (ped ? C.pedEbvPerKg(age) : null) ?? C.ebvPerKg(sex);
    const ebv = m.weightKg ? m.weightKg * ebvKg : null;
    const hgbTarget = C.num(input.hgbTarget) ?? 7;
    // 7 g/dL holds for stable children beyond about four weeks of age as well as adults,
    // so the adult default is right for most of this tool's pediatric cases. A neonate is
    // the exception and does not get a single number here.
    const hgbNote = !ped ? null
      : (age != null && age < 0.0767)
        ? { text: 'Transfusion threshold: the 7 g/dL default on this plan is an adult and older-child figure and should not be used for a newborn. Neonatal thresholds are higher and vary with gestational age, postnatal week and respiratory support, partly because of the mix of fetal and adult hemoglobin and a limited ability to mount a stress response. Get the threshold from your unit\'s neonatal protocol rather than from this number.', sourceIds: ['aabb-pbm-peds'] }
        : { text: 'Transfusion threshold: 7 g/dL applies to hemodynamically stable children as it does to adults, so the allowable blood loss above is on the same footing. The evidence base in children is weaker than in adults, and special populations, cyanotic heart disease and severe hypoxemia among them, warrant a higher threshold.', sourceIds: ['aabb-pbm-peds'] };
    const abl = C.allowableBloodLoss(ebv, C.num(input.labHgb), hgbTarget);

    // Children get POVOC instead. Apfel, STOP-BANG and RCRI are all adult-validated
    // instruments, and reporting them for a child is worse than reporting nothing: a
    // 4-year-old who has OSA was being handed a "low risk" STOP-BANG.
    const povocScore = ped ? C.povoc({
      ageOver3: age != null && age >= 3,
      surgeryOver30: !!(surgery && surgery.durationMin != null && surgery.durationMin >= 30),
      strabismus: hasTag('strabismus'),
      povHistory: conds.has('ponv_hx')
    }) : null;
    const apfelScore = C.apfel({ female: sex === 'female', nonsmoker: !conds.has('smoker'), ponvOrMotion: hasTag('ponv'), postopOpioids: !!input.postopOpioids });
    const rcriScore = C.rcri({
      highRiskSurgery: !!surgery?.rcriHighRisk, ihd: hasTag('ihd'), chf: conds.has('chf'), cvd: hasTag('cvd'),
      insulinDm: conds.has('insulin') || meds.has('insulin_med'), creatinineOver2: C.num(input.labCr) != null && C.num(input.labCr) > 2
    });

    const monitors = [
      { text: 'Continuous pulse oximetry and ECG; noninvasive blood pressure at intervals no greater than 5 min', sourceIds: ['asa-monitoring', 'aana-standards'] },
      { text: usesGeneral ? 'Continual end-tidal CO2 (quantitative capnography recommended), oxygen analyzer with low-oxygen alarm, circuit disconnect alarm' : 'Expired CO2 for moderate or deep sedation', sourceIds: ['asa-monitoring', 'aana-standards'] },
      { text: 'Temperature when a clinically significant change is intended, expected or suspected; active warming to keep normothermia', sourceIds: ['aana-standards'] },
      { text: 'Turn monitor alarms on and audible', sourceIds: ['aana-standards'] }
    ];
    if (paralysis) monitors.push({ text: 'Monitor neuromuscular response; quantitative train-of-four at the adductor pollicis is recommended when available', sourceIds: ['asa-nmb', 'aana-standards'] });
    const efNum = C.num(input.ef);
    if (conds.has('severe_valve') || (conds.has('chf') && efNum != null && efNum < 30) || conds.has('pulm_htn') || surgery?.ebl === 'large')
      monitors.push({ text: 'Consider arterial line: ' + [conds.has('severe_valve') && 'severe valve disease', conds.has('chf') && efNum < 30 && 'EF under 30%', conds.has('pulm_htn') && 'pulmonary hypertension', surgery?.ebl === 'large' && 'large expected blood loss'].filter(Boolean).join(', '), sourceIds: ['tool-cutoff'] });
    if (surgery?.tags?.includes('beachChair')) monitors.push({ text: 'Consider cerebral oximetry; measure BP at head level in beach chair', sourceIds: ['tool-cutoff'] });

    const airwayPlan = [];
    const pedTube = ped ? C.pedEtt(age, m.weightKg) : null;
    if (usesEtt && pedTube) {
      airwayPlan.push({ text: 'Cuffed ETT ' + pedTube.cuffed + ' (age/4 + 3.5), or uncuffed ' + pedTube.uncuffed + ' (age/4 + 4); have a half size each way', sourceIds: ['duracher-2008'] });
      airwayPlan.push({ text: 'Depth about ' + pedTube.depthCm + ' cm at the lip (3 x tube size); confirm by auscultation and EtCO2', sourceIds: ['duracher-2008', 'tool-cutoff'] });
      if (pedTube.note) airwayPlan.push({ text: pedTube.note, sourceIds: ['duracher-2008'] });
    } else if (usesEtt) {
      airwayPlan.push(sex === 'female' ? 'ETT 7.0 to 7.5, depth about 21 cm at the teeth' : 'ETT 7.5 to 8.0, depth about 23 cm at the teeth');
      airwayPlan.push(airway.level === 'low' ? 'Mac 3 or Miller 2; video laryngoscope available' : 'Video laryngoscope first; bougie in the room');
    }
    if (tech.chosen.id === 'lma' || tech.backup?.id === 'lma')
      {
        const sz = (ped ? C.pedLmaSize(m.weightKg) : lmaSize(m.weightKg)) || '?';
        airwayPlan.push({ text: 'LMA size ' + sz + ' by weight.' + lmaCuffNote(sz),
          sourceIds: ['book-nagelhout'], page: 544 });
      }
    if (airway.level === 'high') airwayPlan.push('Difficult airway cart in room; awake fiberoptic considered');
    if (ctx.bmi40 || ctx.osa) airwayPlan.push('Ramp to ear-to-sternal-notch line; preoxygenate to EtO2 about 90%; nasal cannula for apneic oxygenation');

    const emergence = [];
    if (paralysis) emergence.push({ text: 'Confirm quantitative TOF ratio 0.9 or more before extubation; sugammadex preferred over neostigmine for rocuronium block', sourceIds: ['asa-nmb'] });
    // A MAC case still needs an oxygen delivery plan, not just a rescue airway. These go to the
    // front: how you are oxygenating matters before what you would reach for if it goes wrong.
    if (tech.chosen.id === 'mac') {
      const macPlan = [];
      macPlan.push({ text: 'Oxygen delivery, lightest first: nasal cannula, and use the kind with a built-in gas sampling port rather than taping a line to the cheek. A simple face mask is the next step up, and an IV catheter pushed through the mask makes a sampling port if you have no capnography mask.', sourceIds: ['book-barash'], page: 2493 });
      macPlan.push({ text: 'Keep capnography on whatever you use. It catches obstruction early, and that matters most on supplemental oxygen, where desaturation from hypoventilation shows up late and the saturation can look reassuring while the patient is not moving air.', sourceIds: ['book-barash'], page: 2491 });
      if (ctx.osa || ctx.bmi40 || ctx.stopBangHigh || ctx.airwayHigh) {
        macPlan.push({ text: 'With OSA, obesity or a difficult airway, plan for a nasal positive-pressure device such as the SuperNO2VA: a nasal-only positive-pressure system that stents the nasal-to-hypopharyngeal airway open. It runs off the circuit or a flow meter, suits sedation and upper endoscopy where the mouth has to stay free, and also serves for preoxygenation and for oxygen during laryngoscopy. A Boussignac mask is the other option, generating over 10 cm H2O at 15 L/min from a standard oxygen source.', sourceIds: ['book-ehrenwerth'], page: 322 });
      }
      macPlan.push({ text: 'Rescue ladder, in order: reposition and jaw thrust, oral or nasal airway, then assist with the circuit, then an SGA, then intubate. Decide before you start what your trigger is for converting to a general anesthetic.', sourceIds: ['asa-difficult-airway'] });
      if (['airwayArea', 'eye'].some(t => (surgery?.tags || []).includes(t))) {
        macPlan.push({ text: 'Head or neck field with open oxygen running: this is a surgical fire setup. Keep the oxygen as low as the saturation allows, avoid pooling it under the drapes, and agree the plan with the surgeon before the cautery comes out.', sourceIds: ['book-barash'], page: 2478 });
      }
      airwayPlan.unshift(...macPlan);
    }
    const dent = (input.airway || {}).dentition;
    if (dent && dent !== 'intact') {
      const DENT = {
        edentulous: 'No teeth: nothing to damage at laryngoscopy, but the mask seal is harder, so leave dentures in for masking if they are well fitting and take them out before the tube goes in.',
        partial: 'Partial plate, denture or bridge: take removable pieces out before laryngoscopy and account for them, and note fixed bridgework, which cannot be removed and can still be levered.',
        chipped: 'Chipped, broken or capped teeth: document exactly which teeth and photograph if your unit does that, before induction. Caps, crowns and veneers chip easily under a laryngoscope blade.',
        loose: 'Loose teeth: the real risk is avulsion and aspiration. Record which teeth are loose, tell the patient beforehand, consider a tooth guard, and if one comes out, find it before you move on and get a chest film if you cannot.',
        poor: 'Overall poor dentition: this is the documented risk factor. Perianesthetic dental injury runs about 0.02% to 0.07% with general anesthesia and intubation, and it clusters in patients with preexisting poor dentition and with features that predict difficult laryngoscopy, which often travel together.'
      };
      if (DENT[dent]) airwayPlan.push({ text: DENT[dent], sourceIds: ['book-nagelhout'], page: 415 });
      if (dent === 'loose' || dent === 'poor' || dent === 'chipped') {
        airwayPlan.push({ text: 'Minimize the force on the upper incisors: a video laryngoscope levers less than a direct blade, and the teeth are a reason to reach for it early rather than after a difficult first look.', sourceIds: ['book-nagelhout'], page: 415 });
      }
    }
    emergence.push({ text: 'Extubation criteria, clinical: breathing spontaneously, following commands, a five-second sustained head lift, intact gag, airway clear of debris, pain controlled, and the inhaled agent nearly gone. Objective: vital capacity 10 mL/kg or more, tidal volume over 6 mL/kg, negative inspiratory pressure beyond minus 20 cmH2O, sustained tetanus for five seconds, train-of-four ratio above 0.7 to 0.8', sourceIds: ['book-barash'], page: 2361 });
    emergence.push(ctx.aspirationRisk || ctx.osa || airway.level !== 'low'
      ? { text: 'Extubate fully awake (aspiration risk, OSA or airway concern)', sourceIds: ['asa-osa', 'asa-fasting'] }
      : { text: 'Awake extubation by default; deep extubation only with preceptor plan', sourceIds: ['tool-cutoff'] });

    const pacu = [
      ped
        ? { text: 'PONV: POVOC ' + povocScore + ' of 4 (about ' + C.povocRisk(povocScore) + '% risk of vomiting). Give at least two prophylactic interventions at any risk level; add more as risk rises. Scored with POVOC rather than Apfel, which is an adult instrument', sourceIds: ['ponv-5', 'eberhart-povoc'] }
        : { text: 'PONV: Apfel ' + apfelScore + ' of 4 (about ' + C.apfelRisk(apfelScore) + '% risk). Give at least two prophylactic interventions for any risk level; add more as risk rises', sourceIds: ['ponv-5'] },
      { text: 'Pain: multimodal, opioid-sparing plan', sourceIds: ['ponv-5'] }
    ];
    if (ctx.osa || sb.risk === 'high') pacu.push({ text: 'OSA: home CPAP in PACU, head-up, continuous pulse oximetry', sourceIds: ['asa-osa'] });
    if (ped && age >= 1.5 && age <= 6) pacu.push({ text: 'Emergence delirium: common in preschool children after sevoflurane or desflurane, usually starting within 30 min of the end of anesthesia and lasting 15 to 30 min. Score it with the PAED scale, rule out pain first, and treat if the child could hurt themselves. Propofol TIVA lowers the risk; dexmedetomidine is the most effective adjunct, then fentanyl and ketamine', sourceIds: ['ed-bja-2020', 'ed-paeddrugs-2016'] });
    if (conds.has('ex_premature')) pacu.push({ text: 'Ex-premature infant under 60 weeks post-conceptual age: prone to postoperative apnea after a general anesthetic or even light sedation, so plan a monitored admission rather than same-day discharge. A spinal does not remove the need: apnea can still follow a pure spinal, and it is prudent to keep an at-risk infant in hospital either way', sourceIds: ['book-miller'], page: 11052 });

    const complications = [];
    const addC = (what, treat, src, page) => complications.push({ what, treat, sourceIds: src, page });
    if (ctx.aspirationRisk) addC('Aspiration', 'Head down, which keeps pharyngeal contents out of the trachea, then suction, secure the airway and 100% oxygen; bronchoscopy if particulate. Afterwards they may need 24 to 48 hours of monitoring for symptoms to declare themselves. Gastric fluid pH is worth measuring; tracheal aspirate pH is not, because airway secretions dilute it', ['book-stoelting'], 49);
    // Codeine and tramadol are not in this formulary, so nothing here can mis-dose them.
    // The contraindication still belongs on the plan, because the discharge prescription is
    // written by someone else and a tonsillectomy is the exact operation the warning came
    // from: children died of respiratory depression after it, most of them CYP2D6
    // ultra-rapid metabolisers.
    if (ped) addC('Codeine and tramadol are contraindicated here',
      ((surgery && (surgery.tags || []).includes('sharedAirway')) && (surgery && (surgery.tags || []).includes('airwayArea')))
        ? 'Neither drug may be used after tonsillectomy or adenoidectomy in anyone under 18, and neither may be used at all under 12. This is the operation the warning came from. Say so when the discharge analgesia is discussed: scheduled acetaminophen and an NSAID, with a short course of a different opioid only if it is genuinely needed, and extra caution in a child who is obese or has obstructive sleep apnoea, who the FDA singles out as higher risk.'
        : 'Neither drug may be used at all under 12 years, and neither after tonsillectomy or adenoidectomy under 18. Worth stating on any pediatric plan, because the discharge prescription is often written by someone who has not seen this one.',
      ['fda-codeine-tramadol']);

    if (ctx.bmi40 || ctx.osa) addC('Fast desaturation at induction',
      'Ramp the patient: a 20-degree head-up, Fowler\'s or reverse Trendelenburg position lengthens the safe apnea period. Preoxygenate properly, since this is exactly the group where FRC is already small and preoxygenation buys the most. Then apneic oxygenation and an early airway adjunct.',
      ['book-ehrenwerth', 'book-miller'], 322);
    if (airway.level !== 'low') addC('Difficult intubation or ventilation', 'Call for help early, limit attempts, SGA rescue, front-of-neck access per algorithm', ['asa-difficult-airway']);
    if (hasTag('stiffLungs')) addC('Bronchospasm', 'First rule out the mimics, since treatment depends on the cause: tube in a bronchus, secretions, kinked tube, light anesthesia. Then deepen with volatile or IV propofol and give a rapid-acting beta-2 agonist such as albuterol down the tube, remembering that most of a metered dose is lost in the tube, so it takes far more puffs than it would by mouth. Epinephrine if severe', ['book-stoelting'], 35);
    if ((age != null && age >= 65) || conds.has('severe_valve') || (efNum != null && efNum < 40)) addC('Hypotension after induction', 'Titrate the induction dose down and have a vasopressor drawn before you push. Know the number you are defending: myocardial and kidney injury start to show below a mean arterial pressure of about 65, or a fall of about 20% from the preoperative pressure, and how long it lasts matters as much as how low it goes. An older cohort put the threshold lower, under 55, so treat 65 as the margin rather than the cliff.', ['salmasi-2017', 'apsf-hypotension']);
    // Trigger off whichever score actually applies to this patient.
    if (ped ? povocScore >= 3 : apfelScore >= 3) addC('PONV', 'Rescue with an antiemetic from a different class than prophylaxis', ['ponv-5']);
    if (paralysis) addC('Residual neuromuscular blockade', 'Quantitative TOF before extubation; reverse fully', ['asa-nmb']);
    if (surgery && (surgery.tags || []).includes('oneLung')) addC('Hypoxemia on one-lung ventilation', 'Check tube position with the scope first, then FiO2 1.0, CPAP to the non-dependent lung, PEEP to the dependent lung, and ask the surgeon to allow brief two-lung ventilation if it does not resolve. Hypoxia is common in this phase and weaning off 100% may simply not be possible; SpO2 above 88% is the target being titrated to', ['book-barash'], 4455);
    if (surgery && (surgery.tags || []).includes('turp')) addC('TURP syndrome', 'Absorbed irrigation fluid causes dilutional hyponatremia: confusion or restlessness under regional, bradycardia, hypertension then hypotension, visual changes. It usually takes more than 2 L of absorbed irrigant, and runs as high as 1.4% of TURPs. Stop the surgery, send a sodium, treat with fluid restriction and a loop diuretic, and hypertonic saline only for severe symptomatic hyponatremia, corrected slowly', ['book-barash'], 4314);
    if (tech.chosen.id === 'lma') addC('Laryngospasm', 'Well-fitted mask with 100% oxygen and continuous positive pressure of 15 to 20 cmH2O, an assertive jaw thrust lifting the mandible up into the mask, deepen with IV propofol, and call for help. Suction the glottis if blood or secretions are the irritant, then reseat the mask. Succinylcholine if it persists', ['book-barash'], 3756);

    const equipment = ['Machine check, suction on, backup oxygen and bag-valve mask'];
    if (usesEtt) equipment.push('Laryngoscope with blade, ETT plus a half size smaller, stylet, 10 mL syringe, tape, oral airways');
    if (tech.chosen.id === 'lma' || tech.backup?.id === 'lma' || tech.backup?.id === 'sga_rescue') equipment.push('Supraglottic airway size ' + (lmaSize(m.weightKg) || '?') + ' and one size each way');
    if ((tech.chosen.id === 'lma' || tech.backup?.id === 'lma' || tech.backup?.id === 'sga_rescue')
      && (conds.has('gerd') || conds.has('hiatal_hernia') || b >= 35))
      equipment.push('If a supraglottic airway goes in here, primary or rescue, make it a second-generation one with a gastric drain (ProSeal, i-gel): the drain lets you pass a gastric tube and vent the stomach, and the posterior cuff raises the seal pressure. Size down one from an LMA Classic, and expect the first insertion to be a little harder');
    if (airway.level !== 'low') equipment.push('Video laryngoscope and bougie in the room');
    if (conds.has('nmba_allergy')) equipment.push('Prior reaction to a relaxant: have the technique planned so you can avoid one, and the anaphylaxis drugs and dosing to hand before induction');
    if (airway.level === 'high') equipment.push('Difficult airway cart; fiberoptic scope; front-of-neck access kit');
    equipment.push('IV access (' + (surgery?.ebl === 'large' ? 'two large-bore IVs' : 'one working IV') + '), fluid warmer and forced-air warmer');
    if (surgery?.ebl === 'large') equipment.push('Type and crossmatch; rapid infuser; consider cell saver');
    if (hasTag('mh')) equipment.push('MH cart with dantrolene in the room; machine flushed of volatile agent per your facility protocol');
    if (tech.chosen.id === 'regional') equipment.push('Ultrasound, block needles, local anesthetic, lipid emulsion available');
    if (paralysis) equipment.push('Quantitative TOF monitor');
    equipment.push('Emergency drugs drawn up: phenylephrine, ephedrine' + (usesEtt ? ', plus your rescue relaxant' : ''));
    if (usesEtt) f.add('fact:anyParalysis');
    if (m.weightKg != null && m.weightKg < 50) f.add('fact:under50kg');
    ctx.surgeryEbl = surgery?.ebl || null;
    ctx.neuroCase = (surgery?.tags || []).includes('neuro');
    ctx.age = age; ctx.ped = ped; ctx.apfel = apfelScore; ctx.opioidTolerant = meds.has('chronic_opioid') || meds.has('buprenorphine');
    // For a child, LBW and IBW are deliberately collapsed onto actual weight. This is not an
    // oversight to be tidied up later: Devine IBW and the Janmahasatian lean-weight formula are
    // adult formulas, and the adult IBW here already gives up below 60 inches of height, which
    // covers most children. Feeding an adult formula a child's height is the exact failure
    // check-ped-leakage exists to catch, which is why it flags "ideal body weight" and "lean
    // body weight" as adult weight formulas in a pediatric plan. The consequence is real and is
    // stated in pedNotes: an obese adolescent is dosed on actual weight where an adult of the
    // same weight would get a lean-weight reduction on propofol, etomidate and midazolam.
    const drugs = drugPlan(data, f, ctx, tech, ped ? { TBW: m.weightKg, LBW: m.weightKg, IBW: m.weightKg } : { TBW: m.weightKg, LBW: weights.lbw, IBW: weights.ibw });
    const ph = data.physiology?.entries || {};
    const physKeys = [...(age != null && age >= 65 ? ['age_older'] : []), ...(b != null && b >= 30 ? ['obesity'] : []), ...(ped && age >= 1.5 && age <= 6 ? ['emergence_delirium'] : []), ...data.conditions.filter(c => conds.has(c.id)).map(c => c.id)];
    const physiology = physKeys.filter(k => ph[k]).map(k => ({ id: k, label: ph[k].label || condById[k]?.label || k, patho: ph[k].patho, so: ph[k].so, src: ph[k].src || null, page: ph[k].page || null }));
    const pedVitals = ped ? C.pedVitals(age) : null;
    const pedWeight = (ped && m.weightKg == null) ? C.pedWeightEstimate(age) : null;
    const kgB = m.weightKg;
    const mgkg = (lo, hi) => kgB == null ? lo + ' to ' + hi + ' mg/kg' : lo + ' to ' + hi + ' mg/kg = ' + r1(lo * kgB) + ' to ' + r1(hi * kgB) + ' mg';
    const pedBlocks = !ped ? [] : [
      { name: 'Caudal', detail: 'Ropivacaine 0.2% or levobupivacaine 0.25%, ' + mgkg(0.5, 1.2) + '. Volume by Armitage: 0.5 mL/kg' + (kgB ? ' = ' + r1(0.5 * kgB) + ' mL' : '') + ' covers the sacral dermatomes, 1 mL/kg' + (kgB ? ' = ' + r1(kgB) + ' mL' : '') + ' sacral and lumbar, 1.25 mL/kg' + (kgB ? ' = ' + r1(1.25 * kgB) + ' mL' : '') + ' reaches at least mid-thoracic', sourceIds: ['asra-esra-peds', 'caudal-bja-2019'] },
      { name: 'Spinal', detail: kgB == null ? 'Hyperbaric bupivacaine 0.5%: 1 mg/kg under 5 kg, 0.4 mg/kg 5 to 15 kg, 0.3 mg/kg over 15 kg' : (kgB < 5 ? 'Hyperbaric bupivacaine 0.5% 1 mg/kg = ' + r1(kgB) + ' mg (under 5 kg)' : kgB <= 15 ? 'Hyperbaric bupivacaine 0.5% 0.4 mg/kg = ' + r1(0.4 * kgB) + ' mg (5 to 15 kg)' : 'Hyperbaric bupivacaine 0.5% 0.3 mg/kg = ' + r1(0.3 * kgB) + ' mg (over 15 kg)'), sourceIds: ['asra-esra-peds'] },
      { name: 'Upper or lower limb block', detail: 'Bupivacaine or levobupivacaine 0.25%, or ropivacaine 0.2%: ' + mgkg(0.5, 1.5), sourceIds: ['asra-esra-peds'] },
      { name: 'Fascial plane block', detail: 'Bupivacaine 0.25% or ropivacaine 0.2%: ' + mgkg(0.2, 0.75), sourceIds: ['asra-esra-peds'] }
    ];
    const pedNotes = [];
    if (ped) {
      pedNotes.push({ text: 'Doses here are adult doses unless they are per kg. Any card marked "adult fixed dose" needs a pediatric dose looked up before use.', sourceIds: ['tool-cutoff'] });
      pedNotes.push({ text: 'Succinylcholine carries a boxed warning in children: reserve it for emergency intubation or when a vein is not accessible, because cardiac arrest from hyperkalemic rhabdomyolysis has happened in apparently healthy children later found to have an undiagnosed myopathy', sourceIds: ['label-succinylcholine', 'label-quelicin'] });
      pedNotes.push({ text: 'Clear liquids: ASA says 2 hours. European and Canadian pediatric societies allow 1 hour for healthy children, which most US centers have not adopted. Follow your facility policy', sourceIds: ['asa-fasting', 'ped-fasting'] });
      pedNotes.push({ text: 'Weight-for-age formulas (IBW, LBW, adjusted) are adult formulas: dose on actual weight and check against a pediatric reference', sourceIds: ['tool-cutoff'] });
      // The generic note above says which weight is used. For a large adolescent it is worth
      // saying what that costs, because an adult at the same weight would be dosed differently
      // on the same drugs, and because a child below this threshold can still be obese for age.
      if (b != null && b >= 30) pedNotes.push({ text: 'This child\'s BMI is ' + C.round(b, 1) + ', so every per-kilogram figure here is on actual weight. An adult at the same weight would have propofol, etomidate and midazolam reduced onto lean weight, but that reduction is not applied to a child because the lean and ideal weight formulas are adult ones and are not validated in children. Judge the induction doses against a pediatric reference and titrate. Note also that pediatric obesity is defined by BMI percentile for age on the CDC growth charts rather than by an absolute BMI, and this tool does not calculate percentile, so a child under a BMI of 30 may still be obese for their age', sourceIds: ['book-miller', 'tool-cutoff'], page: 8297 });
      if (age < 1) pedNotes.push({ text: 'Local anesthetic clearance is immature in infants: bupivacaine clearance reaches its maximum around 12 months, so repeated or infusion dosing of long-acting agents needs extra caution. Neonates and small infants can also drop their blood pressure after a caudal', sourceIds: ['caudal-bja-2019'] });
      if (age < 1) pedNotes.push({ text: 'Infant: desaturates fast after apnea, from higher oxygen consumption and a smaller ratio of FRC to closing volume. The hypoxemia can then tip them into a bradycardic, poorly perfusing state, which is why bradycardia in a child is treated as hypoxia first. Capnography catches the apnea early, through a sudden drop or loss of the trace. Have the airway and temperature plan ready before you induce', sourceIds: ['book-barash'], page: 2112 });
    }
    const ventilation = usesGeneral ? ventPlan({ ibw: weights.ibw, bmi: b, surgery, conds, hasTag, vent, age, ped, tech: tech.chosen.id }) : null;
    const mac = usesGeneral ? macPlan({ age, ped, conds, meds, pregnant: conds.has('pregnant') || conds.has('pregnant_t2') }) : null;
    const antibiotics = antibioticPlan(m.weightKg, conds, surgery, surgery && surgery.durationMin, input.allergySeverity, ped);
    const interactions = interactionCheck(meds, conds, drugs);
    const platelets = plateletCheck(C.num(input.labPlt), tech, surgery, conds);
    const blocks = adultBlocks(surgery && surgery.id, conds, meds, ped);
    const positioning = positionPlan(surgery, b);
    const extras = periopExtras({ ped, abl: r0(abl) });
    const steepTrend = /trendelenburg/i.test(input.position || '') || ['robotic', 'turp'].some(x => (surgery?.tags || []).includes(x)) || ['robotic_prostatectomy', 'hysterectomy_lap'].includes(input.surgeryId);
    const pneumo = pneumoperitoneum({ lap: tech.laparoscopic, steepTrend, cardiac: conds.has('cad') || conds.has('chf') || conds.has('severe_valve') || (age != null && age >= 65) });
    const crises = crisisCards({ TBW: m.weightKg, IBW: ped ? m.weightKg : weights.ibw }, { ped, age, mh: hasTag('mh'), regional: tech.chosen.id === 'regional', allergyRisk: conds.has('latex') || conds.has('alpha_gal') || hasTag('allergy'), reactiveAirway: hasTag('stiffLungs') || conds.has('asthma') || conds.has('copd'), laryngospasmRisk: tech.chosen.id === 'lma' || conds.has('uri') || conds.has('smoker') || conds.has('asthma') || (surgery?.tags || []).includes('sharedAirway'), embolismRisk: !!surgery?.laparoscopic || ['cement', 'cementPossible', 'beachChair', 'neuro', 'spine', 'obstetric'].some(x => (surgery?.tags || []).includes(x)) || hasTag('vte'), bradyRisk: !!surgery?.laparoscopic || ['eye', 'vascular'].some(x => (surgery?.tags || []).includes(x)) || meds.has('beta_blocker') || conds.has('pacemaker'), tachyRisk: conds.has('afib') || conds.has('hyperthyroid') });
    const medGuidance = data.medClasses.filter(mc => meds.has(mc.id)).map(mc => ({ label: mc.label, guidance: mc.guidance, sourceIds: mc.sourceIds }));

    const topIssues = [];
    if (ctx.aspirationRisk) topIssues.push('aspiration risk');
    if (airway.level !== 'low') topIssues.push(airway.level + ' airway risk');
    if (ctx.osa || (!ped && sb.risk === 'high')) topIssues.push(ctx.osa ? 'OSA' : 'high STOP-BANG');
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
        ebv: r0(ebv), abl: r0(abl), hgbTarget,
        // Adult scores are withheld for children rather than shown with a caveat, because
        // a number on a one-pager gets read and the caveat does not.
        apfel: ped ? null : apfelScore, apfelRisk: ped ? null : C.apfelRisk(apfelScore),
        stopBang: ped ? null : sb, rcri: ped ? null : rcriScore,
        povoc: povocScore, povocRisk: povocScore == null ? null : C.povocRisk(povocScore),
        hgbNote,
        povocFactors: !ped ? null : [
          (age != null && age >= 3) ? 'age 3 or over' : null,
          (surgery && surgery.durationMin != null && surgery.durationMin >= 30) ? 'surgery over 30 minutes' : null,
          hasTag('strabismus') ? 'strabismus surgery' : null,
          conds.has('ponv_hx') ? 'history of postoperative vomiting' : null
        ].filter(Boolean)
      },
      npo, monitors, ventilation, mac, pneumo, platelets, antibiotics, positioning, extras, interactions, blocks, airwayPlan, emergence, pacu, complications, crises, physiology, physiologySources: data.physiology?.sourceIds || ['core-texts'], medGuidance, drugs, equipment,
      usesGeneral, paralysis,
      ped, ageLabel, pedVitals, pedNotes, pedTube, pedBlocks, pedWeight, ebvKg
    };
  }

  return { buildPlan, quizFromPlan, crisisCards, asaSuggest, airwayScore, technique, test, lmaSize, doseFor, macPlan, plateletCheck };
});
