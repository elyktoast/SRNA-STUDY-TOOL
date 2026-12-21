/* Care plan generator UI: form, live plan, saved-case templates, print views. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // Store name starts with mbu_course_ so the site's existing account sync (app-core + supabase-sync)
  // backs it up and syncs it across devices for signed-in users, with version history.
  const STORE = 'mbu_course_care_plan_cases_v1', OLD_STORE = 'srna.carePlan.cases.v1', MAX_CASES = 300;
  const FIELDS = ['age', 'ageUnit', 'sex', 'height', 'heightUnit', 'weight', 'weightUnit', 'ef', 'glp1Escalation', 'glp1GiSymptoms',
    'surgeryId', 'surgeryOther', 'durationMin', 'laparoscopic', 'emergency', 'regionalPreferred', 'postopOpioids',
    'labHgb', 'hgbTarget', 'labK', 'labCr', 'labPlt', 'labInr', 'npoClear', 'npoLight', 'npoFatty', 'startTime', 'asaOverride', 'allergySeverity'];
  const AIRWAY = ['mallampati', 'ulbt', 'tmd', 'mouth', 'neckCirc', 'neckRom', 'cspine', 'beard', 'dentition', 'priorNeckSurgery', 'radiation', 'mass'];
  let data = null, src = {}, lastPlan = null;

  async function load() {
    const get = async f => { const r = await fetch('data/' + f, { cache: 'no-cache' }); if (!r.ok) throw Error(f + ' HTTP ' + r.status); return r.json(); };
    const [c, s, r, so, m, d, ph] = await Promise.all(['conditions.json', 'surgeries.json', 'rules.json', 'sources.json', 'med-classes.json', 'drugs.json', 'physiology.json'].map(get));
    data = { conditions: c.conditions, systems: c.systems, surgeries: s.surgeries, rules: r.rules, sources: so.sources, medClasses: m.medClasses, drugs: d.drugs, physiology: ph };
    src = Object.fromEntries(data.sources.map(x => [x.id, x]));
  }

  function buildForm() {
    // One collapsed drawer per system. With 70-odd conditions a flat list is a wall, and the
    // quick-add box above is the fast path anyway: this is the fallback for browsing.
    $('condGroups').innerHTML = data.systems.map(sys => {
      const items = data.conditions.filter(c => c.system === sys.id);
      if (!items.length) return '';
      return '<details class="cp-group"><summary>' + esc(sys.label) + ' <span class="cp-count" data-sys="' + esc(sys.id) + '"></span></summary><div class="cp-chips">' +
        items.map(c => '<label class="cp-check"><input type="checkbox" data-cond="' + esc(c.id) + '" data-in-sys="' + esc(sys.id) + '"> ' + esc(c.label) + '</label>').join('') + '</div></details>';
    }).join('');
    $('medList').innerHTML = data.medClasses.map(mc => '<label class="cp-check"><input type="checkbox" data-med="' + esc(mc.id) + '"> ' + esc(mc.label) + '</label>').join('');
    $('surgeryId').innerHTML = '<option value="">Select a procedure</option>' + data.surgeries.map(s => '<option value="' + esc(s.id) + '">' + esc(s.label) + '</option>').join('');
    buildIndex();
    segmentize('sex');
    segmentize('mallampati', { short: { '': 'N/A', '1': 'I', '2': 'II', '3': 'III', '4': 'IV' } });
    segmentize('ulbt', { short: { '': 'N/A', '1': 'I', '2': 'II', '3': 'III' } });
    segmentize('neckRom');
    segmentize('dentition', { short: { intact: 'Intact', edentulous: 'Edentulous', partial: 'Partial', chipped: 'Chipped', loose: 'Loose', poor: 'Poor' } });
    segmentize('laparoscopic');
    segmentize('asaOverride', { short: { '': 'Auto' } });
    segmentize('allergySeverity', { short: { '': 'Not specified', mild: 'Rash or unknown', severe: 'Anaphylaxis, SJS or TEN' } });
    segmentize('ageUnit', { compact: true });
    segmentize('heightUnit', { compact: true });
    segmentize('weightUnit', { compact: true });
  }

  // Counts beside each system drawer, so a collapsed drawer still shows it holds something.
  function paintCounts() {
    document.querySelectorAll('.cp-count[data-sys]').forEach(el => {
      const n = document.querySelectorAll('[data-in-sys="' + CSS.escape(el.dataset.sys) + '"]:checked').length;
      el.textContent = n ? String(n) : '';
      el.classList.toggle('on', !!n);
    });
  }

  // Normalizing for search: lowercase, strip punctuation, so "a-fib" and "a fib" both match.
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  let searchIndex = [];

  function buildIndex() {
    const sysLabel = Object.fromEntries(data.systems.map(s => [s.id, s.label]));
    searchIndex = [
      ...data.conditions.map(c => ({
        kind: 'cond', id: c.id, label: c.label, group: sysLabel[c.system] || 'Other',
        hay: [norm(c.label), ...(c.aliases || []).map(norm)],
      })),
      ...data.medClasses.map(mc => ({
        kind: 'med', id: mc.id, label: mc.label, group: 'Home medication',
        hay: [norm(mc.label), ...(mc.aliases || []).map(norm)],
      })),
    ];
  }

  // Ranked so an exact or prefix hit beats a buried substring: typing "ms" should offer multiple
  // sclerosis before anything that merely contains those letters.
  function searchItems(q) {
    const n = norm(q);
    if (n.length < 2) return [];
    const out = [];
    for (const it of searchIndex) {
      let best = 0;
      for (const h of it.hay) {
        if (h === n) { best = Math.max(best, 4); continue; }
        if (h.startsWith(n)) { best = Math.max(best, 3); continue; }
        if (h.split(' ').some(w => w.startsWith(n))) { best = Math.max(best, 2); continue; }
        if (h.includes(n)) best = Math.max(best, 1);
      }
      if (best) out.push({ it, score: best });
    }
    return out.sort((a, b) => b.score - a.score || a.it.label.length - b.it.label.length)
      .slice(0, 8).map(x => x.it);
  }

  const boxFor = it => document.querySelector('[data-' + it.kind + '="' + CSS.escape(it.id) + '"]');
  function setPicked(kind, id, on) {
    const el = document.querySelector('[data-' + kind + '="' + CSS.escape(id) + '"]');
    if (!el) return;
    el.checked = on;
    update();
  }

  function renderTray() {
    const tray = $('cpTray'); if (!tray) return;
    const picked = [];
    document.querySelectorAll('[data-cond]').forEach(el => el.checked && picked.push({ kind: 'cond', id: el.dataset.cond }));
    document.querySelectorAll('[data-med]').forEach(el => el.checked && picked.push({ kind: 'med', id: el.dataset.med }));
    if (!picked.length) { tray.innerHTML = '<p class="cp-small cp-tray-empty">Nothing added yet. A plan still builds without any history.</p>'; return; }
    const byId = Object.fromEntries(searchIndex.map(x => [x.kind + ':' + x.id, x]));
    tray.innerHTML = '<p class="cp-small"><strong>' + picked.length + ' added</strong></p><div class="cp-traychips">' + picked.map(p => {
      const it = byId[p.kind + ':' + p.id];
      return '<button type="button" class="cp-traychip ' + p.kind + '" data-drop-kind="' + esc(p.kind) + '" data-drop-id="' + esc(p.id) + '">'
        + esc(it ? it.label : p.id) + '<span aria-hidden="true">&times;</span><span class="cp-sr">Remove</span></button>';
    }).join('') + '</div>';
  }

  function initSearch() {
    const box = $('cpSearch'), list = $('cpSearchList');
    if (!box || !list) return;
    let items = [], active = -1;

    const close = () => { list.hidden = true; box.setAttribute('aria-expanded', 'false'); active = -1; };
    function draw() {
      if (!items.length) {
        list.innerHTML = '<li class="cp-noresult">No match. Try the system list below.</li>';
        list.hidden = false; box.setAttribute('aria-expanded', 'true'); return;
      }
      list.innerHTML = items.map((it, i) => {
        const on = !!(boxFor(it) || {}).checked;
        return '<li role="option" id="cpOpt' + i + '" aria-selected="' + (i === active) + '" class="' + (i === active ? 'on ' : '') + (on ? 'picked' : '') + '" data-i="' + i + '">'
          + '<span class="cp-optlabel">' + esc(it.label) + '</span>'
          + '<span class="cp-optgroup">' + esc(it.group) + '</span>'
          + (on ? '<span class="cp-opttick" aria-label="already added">&#10003;</span>' : '') + '</li>';
      }).join('');
      list.hidden = false; box.setAttribute('aria-expanded', 'true');
    }
    function choose(i) {
      const it = items[i]; if (!it) return;
      const el = boxFor(it);
      setPicked(it.kind, it.id, !(el && el.checked));
      box.value = ''; items = []; close(); box.focus();
    }
    box.addEventListener('input', () => { items = searchItems(box.value); active = items.length ? 0 : -1; box.value.trim().length < 2 ? close() : draw(); });
    box.addEventListener('keydown', e => {
      if (e.key === 'Escape') { box.value = ''; close(); return; }
      if (!items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
    });
    list.addEventListener('mousedown', e => { const li = e.target.closest('[data-i]'); if (li) { e.preventDefault(); choose(Number(li.dataset.i)); } });
    box.addEventListener('blur', () => setTimeout(close, 150));
    $('cpTray')?.addEventListener('click', e => {
      const chip = e.target.closest('[data-drop-id]');
      if (chip) setPicked(chip.dataset.dropKind, chip.dataset.dropId, false);
    });
  }

  // Segmented control: the <select> stays the source of truth, so collect(), apply() and saved
  // cases keep working untouched. The buttons carry the semantics; the select is hidden from AT.
  function segmentize(id, opts = {}) {
    const sel = $(id); if (!sel || sel.dataset.seg) return;
    sel.dataset.seg = '1';
    const group = document.createElement('div');
    group.className = 'cp-seg' + (opts.compact ? ' compact' : '');
    group.setAttribute('role', 'radiogroup');
    const label = sel.closest('label');
    const name = sel.getAttribute('aria-label') || (label ? label.childNodes[0]?.textContent?.trim() : '') || id;
    group.setAttribute('aria-label', name);
    const paint = () => {
      group.innerHTML = [...sel.options].map(o => {
        const blank = o.value === '' && /^(select|select a procedure)$/i.test(o.textContent.trim());
        const text = opts.short?.[o.value] ?? (blank ? 'N/A' : o.textContent);
        return '<button type="button" role="radio" aria-checked="' + (o.value === sel.value) + '" class="'
          + (o.value === sel.value ? 'on' : '') + (blank || o.value === '' ? ' none' : '') + '" data-v="' + esc(o.value)
          + '" tabindex="' + (o.value === sel.value ? '0' : '-1') + '">' + esc(text) + '</button>';
      }).join('');
    };
    group.addEventListener('click', e => {
      const b = e.target.closest('[data-v]'); if (!b) return;
      sel.value = b.dataset.v; paint();
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    group.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const vals = [...sel.options].map(o => o.value);
      const i = vals.indexOf(sel.value);
      sel.value = vals[(i + (e.key === 'ArrowRight' ? 1 : -1) + vals.length) % vals.length];
      paint(); group.querySelector('.on')?.focus();
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    sel.classList.add('cp-sr');
    sel.setAttribute('tabindex', '-1');
    sel.setAttribute('aria-hidden', 'true');
    sel.after(group);
    sel.addEventListener('change', paint); // keeps the buttons right when a saved case is loaded
    paint();
  }

  const val = el => el.type === 'checkbox' ? el.checked : el.value;
  // PHI guard. The page asks users not to enter identifiers, but a request is not a control and the
  // free-text fields sync to the cloud. These patterns are deliberately high-precision: a false
  // positive nags someone who did nothing wrong, which teaches them to click through warnings.
  const PHI_PATTERNS = [
    { re: /\b\d{3}-\d{2}-\d{4}\b/, what: 'something formatted like a Social Security number' },
    { re: /\b\d{6,}\b/, what: 'a long run of digits, which looks like an MRN or account number' },
    { re: /\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/, what: 'something formatted like a date of birth' },
    { re: /\b(mrn|dob|ssn|medical record)\b/i, what: 'the words MRN, DOB, SSN or medical record' },
    { re: /\b(mr|mrs|ms|dr)\.?\s+[a-z]{2,}/i, what: 'a title followed by a name' },
  ];
  function phiWarning(text) {
    const t = String(text || '');
    for (const p of PHI_PATTERNS) if (p.re.test(t)) return p.what;
    return null;
  }
  // Returns true when it is safe to proceed.
  function phiCheck(fields) {
    for (const [name, text] of fields) {
      const found = phiWarning(text);
      if (!found) continue;
      return confirm(
        'The ' + name + ' contains ' + found + '.\n\n'
        + 'Saved cases sync to your account, so anything you type here leaves this device. '
        + 'Never put a patient identifier in a care plan.\n\n'
        + 'Click Cancel to go back and edit it, or OK if this is not an identifier.'
      );
    }
    return true;
  }

  // Cases saved before dentition became a select carry airway.edentulous as a boolean.
  function migrateDentition(input) {
    const a = input && input.airway;
    if (!a) return input;
    if (!a.dentition && (a.edentulous === true || a.edentulous === 'true')) a.dentition = 'edentulous';
    return input;
  }

  function collect() {
    const input = { conditions: [], meds: [], airway: {} };
    for (const f of FIELDS) input[f] = val($(f));
    if (input.ageUnit !== 'months' && +input.age > 89) input.age = '90'; // ages over 89 are recorded as 90 so no age can identify a patient
    for (const f of AIRWAY) input.airway[f] = val($(f));
    document.querySelectorAll('[data-cond]').forEach(el => el.checked && input.conditions.push(el.dataset.cond));
    document.querySelectorAll('[data-med]').forEach(el => el.checked && input.meds.push(el.dataset.med));
    input.asaOverride = input.asaOverride || '';
    return input;
  }
  function apply(input) {
    for (const f of FIELDS) { const el = $(f); if (!el) continue; if (el.type === 'checkbox') el.checked = !!input[f]; else el.value = input[f] ?? ''; }
    for (const f of AIRWAY) { const el = $(f); if (el.type === 'checkbox') el.checked = !!input.airway?.[f]; else el.value = input.airway?.[f] ?? (f === 'neckRom' ? 'normal' : ''); }
    document.querySelectorAll('[data-cond]').forEach(el => { el.checked = (input.conditions || []).includes(el.dataset.cond); });
    document.querySelectorAll('[data-med]').forEach(el => { el.checked = (input.meds || []).includes(el.dataset.med); });
    if (!$('heightUnit').value) $('heightUnit').value = 'cm';
    if (!$('weightUnit').value) $('weightUnit').value = 'kg';
    update();
  }

  // Like cite(), but renders a verified page when the entry carries one.
  function citePage(ids, page) {
    if (page && ids && ids.length === 1 && src[ids[0]]) {
      return ' <span class="cp-src">[' + esc(src[ids[0]].org) + ', p. ' + esc(String(page)) + ']</span>';
    }
    return cite(ids);
  }

  // Some rules carry a verified page per source, keyed by source id.
  function citeWithPages(ids, pages) {
    if (!pages || !ids || !ids.length) return cite(ids);
    return ' ' + ids.map(id => {
      const sObj = src[id];
      if (!sObj) return '';
      if (pages[id]) return '<span class="cp-src">[' + esc(sObj.org) + ', p. ' + esc(String(pages[id])) + ']</span>';
      return cite([id]).trim();
    }).filter(Boolean).join(' ');
  }

  function cite(ids) {
    ids = ids || [];
    if (!ids.length) return ' <span class="cp-pending">source pending</span>';
    return ' ' + ids.map(id => {
      const s = src[id]; if (!s) return '';
      if (id === 'tool-cutoff') return '<span class="cp-src">[tool cutoff]</span>';
      if (!s.lastChecked) return '<span class="cp-pending">source pending</span>';
      // A placeholder source names the right books but no verified page: say so precisely,
      // rather than implying there is no source at all.
      if (s.pagePending) return '<span class="cp-pending" title="' + esc(s.title) + '">[core texts, page not verified]</span>';
      if (!s.url) return '<span class="cp-src">[' + esc(s.org) + ']</span>';
      return '<span class="cp-src">[<a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc((s.org + ' ' + ((s.version || '').match(/\d{4}/)?.[0] || '')).trim()) + '</a>]</span>';
    }).join(' ');
  }
  const li = (text, ids, page) => '<li>' + esc(text) + (page ? citePage(ids, page) : cite(ids)) + '</li>';
  // For plan items that carry their own citation: a per-source page map, a single page, or neither.
  const liOf = x => x.pages ? '<li>' + esc(x.text) + citeWithPages(x.sourceIds, x.pages) + '</li>'
    : li(x.text, x.sourceIds, x.page);
  const sec = (n, title, body) => '<section class="cp-sec"><h3><span class="n">' + n + '</span>' + esc(title) + '</h3>' + body + '</section>';
  const kv = pairs => '<div class="cp-kv">' + pairs.filter(p => p[1] != null && p[1] !== '').map(([k, v]) => '<div><span>' + esc(k) + '</span><strong>' + esc(v) + '</strong></div>').join('') + '</div>';

  function nowFor(input) {
    const d = new Date();
    if (input.startTime && /^\d{1,2}:\d{2}$/.test(input.startTime)) { const [h, m] = input.startTime.split(':').map(Number); d.setHours(h, m, 0, 0); }
    return d;
  }

  function render(p, input) {
    const c = p.calc, t = p.technique;
    const ready = c.weightKg && c.heightCm && input.sex;
    const pedBanner = p.ped ? '<p class="cp-flag caution"><b>PEDIATRIC PATIENT (' + esc(p.ageLabel || '') + ')</b>Airway sizing, blood volume and vital sign ranges below are pediatric. Drug cards marked <em>adult fixed dose</em> have no pediatric dose in this tool yet: look those up. Per-kg doses still need checking against a pediatric reference.</p>' : '';
    const flags = p.flags.length ? p.flags.map(f => '<div class="cp-flag ' + f.level + '"><b>' + f.level.toUpperCase() + '</b>' + esc(f.text) + citeWithPages(f.sourceIds, f.pages) + '</div>').join('') : '<p class="cp-empty">No red flags from the inputs so far.</p>';
    // Alternatives used to render as bare labels, which threw away the sourced reasoning
    // behind them. Each one now shows its why and its citation.
    const altList = t.alternatives.length ? t.alternatives.map(a => '<li><strong>' + esc(a.label) + '</strong>'
      + (a.why ? '<br><span class="cp-small">' + esc(a.why) + '</span>' : '')
      + (a.pages ? citeWithPages(a.sourceIds, a.pages) : citePage(a.sourceIds, a.page)) + '</li>').join('') : '';
    const weights = p.ped
      ? kv([['Weight', c.weightKg && c.weightKg + ' kg']]) + '<p class="cp-small">Pediatric: every dose here uses actual weight. IBW, LBW and adjusted body weight are adult formulas and are not shown.</p>'
      : kv([['TBW', c.weightKg && c.weightKg + ' kg'], ['IBW', c.ibw && c.ibw + ' kg'], ['LBW', c.lbw && c.lbw + ' kg'], ['Adjusted BW', c.adjBw && c.adjBw + ' kg']]);
    const html = [
      '<p class="cp-summary">' + esc(p.summary) + '</p>',
      ready ? '' : '<p class="cp-flag consider"><b>NEEDS INPUT</b>Add sex, height and weight for weights, doses and vent settings.</p>',
      pedBanner,
      sec(1, 'Red flags', flags),
      p.platelets ? sec('B', 'Platelet count', '<ul>' + p.platelets.map(x => '<li><strong>'
        + (x.level === 'avoid' ? 'AVOID' : x.level === 'caution' ? 'Caution' : 'Note')
        + ':</strong> ' + esc(x.text) + citePage(x.sourceIds, x.page) + '</li>').join('') + '</ul>') : '',
      p.interactions.length ? sec('!', 'Interaction check', '<ul>' + p.interactions.map(x => '<li><strong>' + (x.level === 'avoid' ? 'AVOID' : 'Caution') + ':</strong> ' + esc(x.text) + citePage(x.sourceIds, x.page) + '</li>').join('') + '</ul><p class="cp-small">Only pairs where a home medication or condition meets a drug that is actually in this plan.</p>') : '',
      sec(2, 'Anesthetic plan', '<ul><li><strong>' + esc(t.chosen.label) + '</strong>: ' + esc(t.chosen.why) + cite(t.chosen.sourceIds) + '</li><li>Backup: ' + esc(t.backup.label) + '. ' + esc(t.backup.why) + cite(t.backup.sourceIds) + '</li>' + altList + '</ul>'),
      sec(3, 'Airway', '<p>Predicted difficulty: <strong>' + esc(p.airway.level) + '</strong> (LEMON ' + p.airway.lemon + ', MOANS ' + p.airway.moans + ', RODS ' + p.airway.rods + ', SMART ' + p.airway.smart + ')' + cite(p.airway.sourceIds) + '</p><ul>' + p.airwayPlan.map(x => typeof x === 'string' ? li(x, ['core-texts']) : liOf(x)).join('') + '</ul>'),
      p.ped ? '<section class="cp-sec"><h3><span class="n">P</span>Pediatric notes</h3>' + (p.pedVitals ? '<p class="cp-small"><strong>' + esc(p.pedVitals.label) + ' reference ranges:</strong> HR ' + esc(p.pedVitals.hr) + ', RR ' + esc(p.pedVitals.rr) + ', systolic ' + esc(p.pedVitals.sbp) + ' (hypotension ' + esc(p.pedVitals.low) + ')' + cite(['pals-vitals']) + '</p>' : '') + '<ul>' + p.pedNotes.map(liOf).join('') + '</ul>' + (p.pedWeight ? '<p class="cp-small"><strong>No weight entered.</strong> An age-based estimate is about ' + p.pedWeight.kg + ' kg, from ' + esc(p.pedWeight.formula) + '. These formulas often underestimate real weights, so weigh the child: this is for planning only, never for dosing.' + cite(['apls-weight']) + '</p>' : '') + '<p class="cp-small"><strong>Regional blocks, single injection:</strong></p><ul>' + p.pedBlocks.map(x => li(x.name + ': ' + x.detail, x.sourceIds)).join('') + '</ul></section>' : '',
      sec(4, 'Medications and doses', weights + (!p.ped && c.ibwNote ? '<p class="cp-small">' + esc(c.ibwNote) + '</p>' : '') + drugTable(p.drugs)),
      sec(5, 'Maintenance and ventilation', p.ventilation ? (
        (c.vent ? '' : '<p class="cp-small">Add height and sex for a calculated tidal volume.</p>')
        + (p.ventilation.suggest ? '<p class="cp-suggest"><strong>Suggested mode: ' + esc(p.ventilation.suggest.mode) + '</strong><br>' + esc(p.ventilation.suggest.why) + ' <span class="cp-small">' + esc(p.ventilation.suggest.note) + '</span></p>' : '')
        + '<ul>' + p.ventilation.plan.map(liOf).join('') + '</ul>'
        + (p.ventilation.adjust.length ? '<p class="cp-small"><strong>Adjust for this patient:</strong></p><ul>' + p.ventilation.adjust.map(liOf).join('') + '</ul>' : '')
        + '<details class="cp-drawer"><summary>Ventilator modes: what each does and when it fits</summary><ul>'
        + p.ventilation.modes.map(m => '<li><strong>' + esc(m.name) + ':</strong> ' + esc(m.what) + '. <em>When:</em> ' + esc(m.when) + '.</li>').join('')
        + '</ul><p class="cp-small">No mode is set as the default here: pick from what your machine offers and what the case needs.' + cite(['ehrenwerth-modes', 'nagelhout-modes']) + '</p></details>'
      ) : '<p class="cp-empty">No ventilator settings for this technique.</p>'),
      p.mac ? sec('M', 'MAC: baseline, this patient, and what moves it',
        '<div class="cp-mactable"><table><thead><tr><th>Agent</th><th>MAC, 30 to 55 yr</th>'
        + (p.mac.pct != null ? '<th>Age-adjusted</th>' : '') + '</tr></thead><tbody>'
        + p.mac.agents.map(a => '<tr><td>' + esc(a.name) + '</td><td>' + a.mac + '%</td>'
          + (p.mac.pct != null ? '<td><strong>' + (a.adj != null ? a.adj + '%' : '\u2014') + '</strong></td>' : '') + '</tr>').join('')
        + '</tbody></table></div>'
        + '<p class="cp-small">Baseline values are for a 30 to 55 year old at 37 \u00b0C and one atmosphere' + citePage(['book-flood'], 421)
        + (p.mac.pct != null ? '. The age-adjusted column applies the linear 6% per decade from age 40, which runs a little steep: Barash gives a 22% fall from 40 to 80, not 24%' + citePage(['book-barash'], 1409) : '')
        + '. These are starting dials, not targets: titrate to the patient.</p>'
        + (p.mac.mine.length ? '<p class="cp-small"><strong>For this patient:</strong></p><ul>' + p.mac.mine.map(x => '<li>' + esc(x.text) + (x.pages ? citeWithPages(x.sourceIds, x.pages) : citePage(x.sourceIds, x.page)) + '</li>').join('') + '</ul>' : '')
        + '<details class="cp-drawer"><summary>Everything that raises, lowers or does not change MAC</summary>'
        + '<p class="cp-small"><strong>Raises MAC:</strong></p><ul>' + p.mac.up.map(x => li(x.text, x.sourceIds, x.page)).join('') + '</ul>'
        + '<p class="cp-small"><strong>Lowers MAC:</strong></p><ul>' + p.mac.down.map(x => li(x.text, x.sourceIds, x.page)).join('') + '</ul>'
        + '<p class="cp-small"><strong>No change:</strong></p><ul>' + p.mac.none.map(x => li(x.text, x.sourceIds, x.page)).join('') + '</ul>'
        + '<p class="cp-flag consider"><b>TEXTS DISAGREE</b>' + esc(p.mac.conflict.text) + citeWithPages(p.mac.conflict.sourceIds, p.mac.conflict.pages) + '</p>'
        + '</details>') : '',
      p.pneumo ? sec('G', 'Pneumoperitoneum', '<p class="cp-small">What insufflating the abdomen does to this patient, and what to do about it.</p>'
        + '<p class="cp-small"><strong>Expect:</strong></p><ul>' + p.pneumo.expect.map(x => li(x.text, x.sourceIds, x.page)).join('') + '</ul>'
        + '<p class="cp-small"><strong>Do:</strong></p><ul>' + p.pneumo.treat.map(x => li(x.text, x.sourceIds, x.page)).join('') + '</ul>'
        + '<details class="cp-drawer"><summary>If subcutaneous emphysema appears</summary><ul>' + li(p.pneumo.emphysema.text, p.pneumo.emphysema.sourceIds, p.pneumo.emphysema.page) + '</ul></details>') : '',
      p.blocks ? sec('R', 'Regional options for this procedure', '<ul>' + p.blocks.options.map(o => '<li><strong>' + esc(o.name) + ':</strong> ' + esc(o.note) + '</li>').join('') + '</ul><p class="cp-small">' + cite(['core-texts']) + '</p><p class="cp-small"><strong>Before you block:</strong></p><ul>' + p.blocks.cautions.map(liOf).join('') + '</ul>') : '',
      sec('A', 'Antibiotic prophylaxis', '<ul>' + p.antibiotics.map(liOf).join('') + '</ul>'),
      sec('P', 'Positioning and nerve protection', '<p class="cp-small"><strong>Position:</strong> ' + esc(p.positioning.position) + '</p><ul>' + p.positioning.points.map(liOf).join('') + '</ul>'),
      sec('T', 'Temperature, blood products and handoff', '<p class="cp-small"><strong>Temperature:</strong></p><ul>' + p.extras.temp.map(liOf).join('') + '</ul><p class="cp-small"><strong>Blood:</strong></p><ul>' + p.extras.transfusion.map(liOf).join('') + '</ul><p class="cp-small"><strong>Routine orders:</strong></p><ul>' + p.extras.routine.map(liOf).join('') + '</ul>' + '<p class="cp-small"><strong>PACU handoff:</strong></p><ul>' + p.extras.handoff.map(liOf).join('') + '</ul>' + '<details class="cp-drawer"><summary>Drawing up emergency drugs: usual concentrations</summary><ul>' + p.extras.dilutions.map(liOf).join('') + '</ul></details>'),
      sec(6, 'Monitors and access', '<ul>' + p.monitors.map(m => li(m.text, m.sourceIds)).join('') + '</ul>' + '<p class="cp-small"><strong>Equipment:</strong></p><ul>' + p.equipment.map(x => li(x, ['core-texts'])).join('') + '</ul>'),
      sec(7, 'Fluids and blood', kv([['Maintenance', c.maint && c.maint + ' mL/h'], ['NPO deficit', c.deficit != null && c.deficit + ' mL'], ['EBV', c.ebv && c.ebv + ' mL'], ['Allowable loss', c.abl != null && c.abl + ' mL']]) + '<p class="cp-small">Deficit uses 4-2-1 times hours since last intake; a teaching value, since full replacement is often skipped now. Allowable loss uses a trigger Hgb of ' + esc(c.hgbTarget) + ' g/dL.</p>'
        + (c.hgbNote ? '<p class="cp-small">' + esc(c.hgbNote.text) + cite(c.hgbNote.sourceIds) + '</p>' : '')),
      sec(8, 'Emergence', '<ul>' + p.emergence.map(liOf).join('') + '</ul>'),
      sec(9, 'PACU', '<ul>' + p.pacu.map(liOf).join('') + '</ul>'),
      sec(10, 'Anticipated complications', p.complications.length ? '<ul>' + p.complications.map(x => '<li><strong>' + esc(x.what) + ':</strong> ' + esc(x.treat) + (x.page ? citePage(x.sourceIds, x.page) : cite(x.sourceIds)) + '</li>').join('') + '</ul>' : '<p class="cp-empty">None flagged yet.</p>'),
      sec(11, 'Physiology and pathophysiology', p.physiology && p.physiology.length ? '<ul class="cp-phys">' + p.physiology.map(x => '<li><strong>' + esc(x.label) + ':</strong> ' + esc(x.patho) + '. <em>So:</em> ' + esc(x.so) + '.' + (x.src && src[x.src] ? ' <span class="cp-src">[' + esc(src[x.src].org) + ', p. ' + x.page + ']</span>' : ' <span class="cp-pending">page citation pending</span>') + '</li>').join('') + '</ul><p class="cp-small">Every line here cites a book and page that was read to confirm it. Page numbers are those of the copy indexed in this site\u2019s source library, not the printed edition.</p>' : '<p class="cp-empty">Check conditions to see the physiology behind them.</p>'),
      sec(12, 'Crisis quick cards', (p.crises || []).map(x => '<details class="cp-crisis' + (x.relevant ? ' rel' : '') + '"' + (x.relevant ? ' open' : '') + '><summary>' + esc(x.name) + (x.relevant ? ' <span class="cp-tag">relevant to this patient</span>' : '') + '</summary><p class="cp-small"><strong>Recognize:</strong> ' + esc(x.recognize) + '</p><ol>' + x.steps.map(st => '<li>' + esc(st) + '</li>').join('') + '</ol>' + (x.weightNote ? '<p class="cp-small"><span class="cp-pending">' + esc(x.weightNote) + '</span></p>' : '') + '<p class="cp-small">' + cite(x.sourceIds) + '</p></details>').join('') + '<p class="cp-small">Doses use actual weight unless noted. Follow your facility crisis protocol.</p>'),
      p.drugs.length ? '<details><summary>Reference: drug cards</summary>' + drugCards(p.drugs) + '</details>' : '',
      '<details><summary>Reference: calculations and scores</summary>' + kv([['Height', c.heightCm && c.heightCm + ' cm'], ['Weight', c.weightKg && c.weightKg + ' kg'], ['BMI', c.bmi], ['Weight class', c.bmiClass], ].concat(p.ped
        ? [['POVOC', c.povoc + ' of 4' + (c.povocRisk != null ? ' (about ' + c.povocRisk + '% risk of vomiting)' : '')]]
        : [['Apfel', c.apfel + ' of 4'], ['STOP-BANG', c.stopBang.score + ' (' + c.stopBang.risk + ')'], ['RCRI', c.rcri + ' of 6']]))
        + (p.ped
          ? '<p class="cp-small">Scored with POVOC rather than Apfel: age 3 or over, surgery over 30 minutes, strabismus surgery, and a history of postoperative vomiting in the child or PONV in a parent or sibling, one point each. '
            + (c.povocFactors && c.povocFactors.length ? 'Present here: ' + esc(c.povocFactors.join(', ')) + '. ' : 'None of the four are present here. ')
            + 'Apfel, STOP-BANG and RCRI are adult-validated and are not shown for a child: several of their items, smoking status among them, cannot be assessed in one.'
            + cite(['eberhart-povoc']) + '</p>'
          : '') + '</details>',
      '<details><summary>Reference: ASA class reasoning</summary><p><strong>' + esc(p.asa.label) + '</strong>' + (p.asa.overridden ? ' (your override)' : ' (suggested)') + '</p><ul>' + (p.asa.reasons.length ? p.asa.reasons.map(x => li('ASA ' + x.asa + ': ' + x.why, [x.src])).join('') : li('No condition raises the class above ASA I.', ['asa-ps'])) + '</ul>' + ((p.asa.notes && p.asa.notes.length) ? '<p class="cp-small"><strong>Pediatric note:</strong> ' + p.asa.notes.map(esc).join(' ') + '</p>' : '') + '</details>',
      '<details><summary>Reference: airway findings</summary><ul>' + Object.entries(p.airway.findings).map(([k, v]) => '<li><strong>' + k + ':</strong> ' + (v.length ? esc(v.join('; ')) : 'none') + '</li>').join('') + '</ul><p class="cp-small">' + esc(p.airway.note) + '</p></details>',
      p.medGuidance.length ? '<details open><summary>Reference: home medications</summary><ul>' + p.medGuidance.map(m => '<li><strong>' + esc(m.label) + ':</strong> ' + (m.guidance ? esc(m.guidance) + cite(m.sourceIds) : '<span class="cp-pending">guidance pending</span>') + '</li>').join('') + '</ul></details>' : '',
      p.npo.met === false ? '<details open><summary>Reference: NPO</summary><ul>' + p.npo.issues.map(x => li(x, ['asa-fasting'])).join('') + '</ul></details>' : '',
      '<details id="sources"><summary>Source list</summary><ul class="cp-sources">' + data.sources.filter(s => s.tier > 0).map(s => '<li>Tier ' + s.tier + ': ' + (s.url ? '<a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc(s.org + ', ' + s.title) + '</a>' : esc(s.org + ', ' + s.title)) + ' (' + esc(s.version) + (s.lastChecked ? '; checked ' + esc(s.lastChecked) : '') + ')</li>').join('') + '</ul></details>'
    ];
    return html.join('');
  }


  function drugTable(list) {
    if (!list || !list.length) return '<p class="cp-empty">No drug data loaded.</p>';
    const roles = [...new Set(list.map(d => d.role))];
    const later = ['Hypotension', 'Hypertension and heart rate', 'Rescue', 'Local anesthetic limits'];
    const block = role => '<div class="cp-drole"><h4>' + esc(role) + '</h4>' + list.filter(d => d.role === role).map(d => {
      const worst = d.flags[0]?.level;
      return '<div class="cp-drug' + (d.recommended ? ' rec' : '') + (worst === 'avoid' ? ' avoid' : '') + '"><div class="cp-drug-top"><strong>' + esc(d.name) + '</strong>' + (d.recommended ? ' <span class="cp-tag">plan</span>' : '') + (worst === 'avoid' ? ' <span class="cp-tag red">avoid</span>' : '') + '<span class="cp-dose">' + esc(d.dose.text) + '</span></div>' +
        '<div class="cp-small">' + esc(d.use) + (d.dose.basis ? ' · ' + esc(d.dose.basis) : '') + (d.weightSrc && !(d.sourceIds || []).includes(d.weightSrc) ? cite([d.weightSrc]).replace('source pending', 'weight choice: source pending') : '') + cite(d.sourceIds) + '</div>' +
        // The engine attaches a note to a dose whose indication the label alone does not
        // convey, such as sugammadex 16 mg/kg being the can't-intubate-can't-ventilate
        // rescue. It was being dropped here, which left the dose looking routine.
        (d.note && d.note !== 'Alternative.' ? '<div class="cp-small cp-usenote">' + esc(d.note) + '</div>' : '') +
        d.flags.map(fl => '<div class="cp-dflag ' + fl.level + '">' + esc(fl.text) + cite(fl.sourceIds) + '</div>').join('') + '</div>';
    }).join('') + '</div>';
    return roles.filter(r => !later.includes(r)).map(block).join('') +
      '<details class="cp-drawer"><summary>Top drawer and rescue drugs, dosed for this patient</summary>' + roles.filter(r => later.includes(r)).map(block).join('') + '</details>';
  }
  // Kinetics live on the use, not the drug. Prefer the use the plan picked, then any use that has them.
  // Renders one kinetics line from `k` exactly as given, with no fallback to another
  // use: a caller that wants fallback resolves it first. Taking the fallback here is
  // what hid the per-use peak explanations behind whichever use happened to have an onset.
  function kineticsLine(k, drug) {
    k = k || {};
    const val = v => v ? esc(v) : '<span class="cp-pending">pending</span>';
    const c = (k.kineticSrc
      ? (k.kineticPage && src[k.kineticSrc]
          ? ' <span class="cp-src">[' + esc(src[k.kineticSrc].org) + ', p. ' + esc(String(k.kineticPage)) + ']</span>'
          : cite([k.kineticSrc]))
      : '')
      // A second reference behind the same figure, where one exists. These were set on the
      // relaxant peaks and never rendered, so the Kopman measurement they rest on was invisible.
      + (k.peakAlsoSrc && src[k.peakAlsoSrc] ? cite([k.peakAlsoSrc]) : '');
    const scope = (k.label && (drug.uses || []).length > 1) ? ' <span class="cp-small">(' + esc(k.label) + ')</span>' : '';
    // "pending" means a number exists and has not been filled in. Where a peak is not a meaningful
    // number at all, an infusion titrated to effect or a maximum-dose ceiling, say that instead.
    const peak = k.peak ? esc(k.peak)
      : k.peakNA ? '<span class="cp-na">' + esc(/^not applicable/i.test(k.peakNA) ? k.peakNA : 'not applicable, ' + k.peakNA) + '</span>'
      : k.peakNotStated ? '<span class="cp-na">' + esc(k.peakNotStated)
          + (k.peakNotStatedSrc && src[k.peakNotStatedSrc]
              ? ' [' + esc(src[k.peakNotStatedSrc].org) + (k.peakNotStatedPage ? ', p. ' + esc(String(k.peakNotStatedPage)) : '') + ']'
              : '') + '</span>'
      : '<span class="cp-pending">pending</span>';
    return '<li><strong>Onset:</strong> ' + val(k.onset) + ' &middot; <strong>Peak:</strong> ' + peak
      + ' &middot; <strong>Duration:</strong> ' + val(k.duration) + c + scope + '</li>';
  }

  const hasKinetics = u => !!(u && (u.onset || u.peak || u.peakNA || u.peakNotStated || u.duration));

  // One card per drug (drugCards dedupes by drugId), so a drug whose uses have
  // genuinely different kinetics needs a line per use. Otherwise the second use's
  // numbers, or its sourced reason for having no peak, never reach the screen.
  function kineticsLines(item, drug) {
    const uses = (drug.uses || []).filter(hasKinetics);
    if (uses.length <= 1) return kineticsLine(hasKinetics(item) ? item : uses[0], drug);
    const seen = new Set(), out = [];
    for (const u of uses) {
      const key = [u.onset, u.peak, u.peakNA, u.peakNotStated, u.duration, u.kineticSrc, u.kineticPage].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(kineticsLine(u, drug));
    }
    return out.join('');
  }

  function drugCards(list) {
    const seen = new Set(), cards = [];
    for (const d of list || []) {
      if (seen.has(d.drugId)) continue; seen.add(d.drugId);
      const x = data.drugs.find(y => y.id === d.drugId); if (!x) continue;
      cards.push('<details class="cp-card"><summary>' + esc(x.name) + ' <span class="cp-small">' + esc(x.class) + '</span></summary><ul>' +
        kineticsLines(d, x) +
        '<li><strong>Mechanism:</strong> ' + esc(x.moa) + citePage([x.moaSrc], x.moaPage) + '</li>' +
        x.uses.map(u => '<li><strong>' + esc(u.label) + ':</strong> ' + esc(u.perKg ? u.perKg[0] + (u.perKg[1] !== u.perKg[0] ? ' to ' + u.perKg[1] : '') + ' ' + u.unit + '/kg' : u.fixed ? u.fixed[0] + (u.fixed[1] !== u.fixed[0] ? ' to ' + u.fixed[1] : '') + ' ' + u.unit : u.rate || (u.ratio ? u.ratio + ' mg per mg neostigmine' : 'dose pending')) + (u.onset ? '; onset ' + esc(u.onset) : '') + (u.duration ? '; duration ' + esc(u.duration) : '') + (u.why ? '. Why: ' + esc(u.why) : '') + (u.note ? '. ' + esc(u.note) : '') + cite(u.src) + '</li>').join('') +
        (x.notes ? '<li>' + esc(x.notes) + '</li>' : '') +
        '<li><strong>Watch for:</strong><ul>' + x.sideEffects.map(se => '<li>' + esc(se.effect) + ': ' + esc(se.treat) + '</li>').join('') + '</ul>' + cite(x.sourceIds) + '</li></ul></details>');
    }
    return cards.join('');
  }

  function onePager(p) {
    const c = p.calc, t = p.technique, L = a => '<ul>' + a.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>';
    const s = (title, body) => '<section><h3>' + esc(title) + '</h3>' + body + '</section>';
    return '<h2>' + esc(p.summary) + '</h2><div class="cols">' + [
      s('Red flags', p.flags.length ? '<ul>' + p.flags.map(f => '<li class="flag">' + esc(f.level.toUpperCase() + ': ' + f.text) + '</li>').join('') + '</ul>' : '<p>None.</p>'),
      s('Plan', L([t.chosen.label + ': ' + t.chosen.why, 'Backup: ' + t.backup.label])),
      s('Airway (' + p.airway.level + ' risk)', L(p.airwayPlan.map(x => typeof x === 'string' ? x : x.text))),
      s('Weights', L(['TBW ' + (c.weightKg ?? '?') + ' kg, IBW ' + (c.ibw ?? '?') + ' kg, LBW ' + (c.lbw ?? '?') + ' kg' + (c.adjBw ? ', adjusted ' + c.adjBw + ' kg' : ''), 'BMI ' + (c.bmi ?? '?') + (c.bmiClass ? ' (' + c.bmiClass + ')' : '')])),
      p.drugs.length ? s('Drugs (plan)', L(p.drugs.filter(d => (d.recommended || d.role === 'Opioid' || ['phenylephrine', 'ephedrine'].includes(d.drugId) || (d.drugId === 'atropine') || (d.drugId === 'epinephrine' && d.use.startsWith('Anaphylaxis'))) && d.dose.text.length < 40).filter(d => !(d.flags[0]?.level === 'avoid')).map(d => d.name + ': ' + d.dose.text + (d.flags.length ? ' (' + d.flags[0].level + ')' : '')))) : '',
      p.usesGeneral && c.vent ? s('Vent', L(['TV ' + c.vent.tvLow + ' to ' + c.vent.tvHigh + ' mL, RR 10 to 14, PEEP 5, plateau under 30'])) : '',
      s('Monitors', L(p.monitors.map(m => m.text))),
      s('Fluids', L(['Maintenance ' + (c.maint ?? '?') + ' mL/h' + (c.deficit != null ? ', deficit ' + c.deficit + ' mL' : ''), 'EBV ' + (c.ebv ?? '?') + ' mL' + (c.abl != null ? ', allowable loss ' + c.abl + ' mL' : '')]
        .concat(p.ped && c.hgbNote && /should not be used for a newborn/.test(c.hgbNote.text)
          ? ['Transfusion threshold: 7 g/dL is not a newborn figure. Use the neonatal protocol.'] : []))),
      s('Emergence', L(p.emergence.map(x => x.text))),
      s('PACU', L(p.pacu.map(x => x.text))),
      s('Complications', L(p.complications.map(x => x.what + ': ' + x.treat))),
      s('Scores', L([p.asa.label + (p.asa.overridden ? ' (override)' : ''),
        p.ped ? 'POVOC ' + c.povoc + '/4' + (c.povocRisk != null ? ' (~' + c.povocRisk + '% vomiting risk)' : '') + '. Adult scores not applicable.'
              : 'Apfel ' + c.apfel + '/4, STOP-BANG ' + c.stopBang.score + '/8, RCRI ' + c.rcri + '/6']))
    ].join('') + '</div><p style="font-size:7.5pt;margin-top:4px">Educational use only. Verify every dose and plan with your preceptor and institutional policy.</p>';
  }

  let one = null;
  function update() {
    if (!data) return;
    const input = collect();
    document.querySelector('.cp-glp1').hidden = !input.meds.includes('glp1');
    document.querySelector('.cp-allergy').hidden = !input.conditions.includes('beta_lactam_allergy');
    $('surgeryOtherWrap').hidden = input.surgeryId !== 'other';
    // Show what the tool assumed for this procedure, and say it is an assumption. A typical
    // duration drives the NPO deficit and the antibiotic redose clock, so it should not be silent.
    const sg = data.surgeries.find(x => x.id === input.surgeryId), hint = $('surgeryTypical');
    if (hint) {
      const parts = [];
      if (sg && sg.durationMin) parts.push(sg.durationMin + ' min');
      if (sg && sg.ebl) parts.push('blood loss ' + sg.ebl);
      if (sg && sg.position) parts.push(sg.position); // kept as written: Trendelenburg is a proper noun
      hint.hidden = !parts.length;
      hint.textContent = parts.length
        ? 'Typical for this procedure: ' + parts.join(' \u00b7 ') + (input.durationMin ? '. Your duration is being used instead.' : '. Auto-filled; type a duration to override.')
        : '';
    }
    try {
      lastPlan = CarePlanEngine.buildPlan(input, data, nowFor(input));
      $('plan').innerHTML = render(lastPlan, input);
      if (!one) { one = document.createElement('div'); one.className = 'cp-onepager'; $('plan').after(one); }
      one.innerHTML = onePager(lastPlan);
      renderTray(); paintCounts(); refreshStep();
    } catch (e) {
      $('plan').innerHTML = '<p class="cp-flag avoid"><b>ERROR</b>' + esc(e.message) + '</p>';
    }
  }

  // Saved cases (browser storage, with export/import)
  const readCases = () => { try { const v = JSON.parse(localStorage.getItem(STORE) || '{"cases":[]}'); return Array.isArray(v) ? v : (v.cases || []); } catch { return []; } };
  const writeCases = list => {
    try {
      localStorage.setItem(STORE, JSON.stringify({ version: 1, cases: list.slice(0, MAX_CASES) }));
      window.MBUSync?.touchStore?.(STORE); // marks the store changed and schedules a cloud push when signed in
      return true;
    } catch { return false; }
  };
  function migrateOld() {
    try {
      const old = JSON.parse(localStorage.getItem(OLD_STORE) || 'null');
      if (Array.isArray(old) && old.length) {
        const list = readCases(), ids = new Set(list.map(x => x.id));
        writeCases([...list, ...old.filter(x => !ids.has(x.id))]);
      }
      localStorage.removeItem(OLD_STORE);
    } catch {}
  }
  function syncStatus() {
    const info = window.MBUSupabase?.status?.() || {};
    $('caseSync').textContent = info.signedIn
      ? 'Saved cases sync to your account and other signed-in devices.'
      : 'Saved cases stay on this device until you sign in; then they sync to your account.';
  }
  const msg = t => { $('caseMsg').textContent = t; };
  function refreshCases(selectId) {
    const list = readCases();
    $('caseSelect').innerHTML = list.length ? list.map(x => '<option value="' + esc(x.id) + '">' + esc(x.label || 'Untitled case') + ' (' + esc(new Date(x.savedAt).toLocaleDateString()) + ')</option>').join('') : '<option value="">No saved cases yet</option>';
    if (selectId) $('caseSelect').value = selectId;
  }
  function wireCases() {
    $('caseSave').addEventListener('click', () => {
      if (!phiCheck([['case label', $('caseLabel').value], ['procedure description', $('surgeryOther').value]])) return;
      const list = readCases(), id = 'c' + Date.now();
      list.unshift({ id, label: $('caseLabel').value.trim() || 'Untitled case', savedAt: new Date().toISOString(), input: collect() });
      msg(writeCases(list) ? 'Saved.' : 'Could not save: browser storage is off or full.');
      refreshCases(id);
    });
    $('caseLoad').addEventListener('click', () => {
      const c = readCases().find(x => x.id === $('caseSelect').value);
      if (!c) return msg('Pick a saved case first.');
      apply(migrateDentition(c.input)); $('caseLabel').value = c.label + ' (copy)';
      msg('Loaded as a template. Change the patient data, then save as a new case.');
    });
    $('caseDelete').addEventListener('click', () => {
      const id = $('caseSelect').value; if (!id) return;
      const c = readCases().find(x => x.id === id);
      if (!c) return;
      if ($('caseDelete').dataset.armed !== id) { $('caseDelete').dataset.armed = id; $('caseDelete').textContent = 'Tap again to delete'; return; }
      writeCases(readCases().filter(x => x.id !== id)); delete $('caseDelete').dataset.armed; $('caseDelete').textContent = 'Delete';
      refreshCases(); msg('Deleted "' + c.label + '".');
    });
    $('caseSelect').addEventListener('change', () => { delete $('caseDelete').dataset.armed; $('caseDelete').textContent = 'Delete'; });
    $('caseNew').addEventListener('click', () => { $('cpForm').reset(); $('caseLabel').value = ''; update(); msg('Form cleared.'); });
    $('caseExport').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ app: 'srna-care-plan', version: 1, cases: readCases() }, null, 1)], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'care-plan-cases.json'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    $('caseImport').addEventListener('change', async e => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const j = JSON.parse(await file.text()), incoming = Array.isArray(j) ? j : j.cases;
        if (!Array.isArray(incoming)) throw Error('no cases in file');
        const list = readCases(), ids = new Set(list.map(x => x.id));
        const clean = incoming.filter(x => x && x.input && typeof x.input === 'object' && !ids.has(x.id)).map(x => ({ id: String(x.id || 'c' + Math.random()), label: String(x.label || 'Imported case').slice(0, 60), savedAt: x.savedAt || new Date().toISOString(), input: x.input }));
        writeCases([...clean, ...list]); refreshCases(); msg('Imported ' + clean.length + ' case' + (clean.length === 1 ? '' : 's') + '.');
      } catch (err) { msg('Import failed: ' + err.message); }
      e.target.value = '';
    });
  }

  // Offline support: network-first worker so the page still opens without a connection.
  function registerOffline() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    const url = new URL('sw.js', document.baseURI).href;
    navigator.serviceWorker.register(url, { scope: './' }).catch(() => {});
    const show = () => { const el = $('offlineNote'); if (el) el.hidden = navigator.onLine; };
    window.addEventListener('online', show); window.addEventListener('offline', show); show();
  }


  // Quiz mode: preceptor-style questions built from the plan on screen.
  let quizOpen = false;
  function toggleQuiz() {
    const panel = $('quizPanel'), btn = $('quizMe');
    quizOpen = !quizOpen;
    panel.hidden = !quizOpen;
    btn.textContent = quizOpen ? 'Hide questions' : 'Quiz me';
    if (!quizOpen) return;
    if (!lastPlan) { panel.innerHTML = '<p class="cp-empty">Build a plan first.</p>'; return; }
    const qs = CarePlanEngine.quizFromPlan(lastPlan, {});
    panel.innerHTML = '<h3>Questions a preceptor might ask</h3>' + qs.map((q, i) =>
      '<details class="cp-q"><summary><strong>' + (i + 1) + '.</strong> ' + esc(q.ask) + '</summary>'
      + '<p><strong>From your plan:</strong> ' + esc(q.answer) + '</p>'
      + (q.why ? '<p class="cp-small">' + esc(q.why) + '</p>' : '') + '</details>').join('')
      + '<p class="cp-small">These answers are read back from the plan you built, so they are only as good as the inputs. Say yours out loud before opening each one.</p>';
  }

  // Plan-first: hide the generated plan so you commit to your own answer before comparing.
  let covered = false;
  function toggleCover() {
    const btn = $('coverPlan'), panel = $('myPlanPanel'), plan = $('plan');
    covered = !covered;
    btn.setAttribute('aria-pressed', String(covered));
    btn.textContent = covered ? 'Show the plan' : 'Hide plan (write mine first)';
    plan.classList.toggle('cp-covered', covered);
    panel.hidden = !covered;
    if (covered && !panel.dataset.built) {
      panel.dataset.built = '1';
      panel.innerHTML = '<h3>Your plan first</h3><p class="cp-small">Write what you would do, then show the plan and compare. Nothing here is saved or sent anywhere.</p>'
        + ['Technique and why', 'Airway plan and backup', 'Induction drugs and doses', 'Main risks', 'PONV and analgesia plan']
          .map(l => '<label class="cp-mine"><span>' + l + '</span><textarea rows="2" aria-label="' + l + '"></textarea></label>').join('');
    }
  }


  // Four-step form. The plan still rebuilds on every input, so stepping is only about what is on
  // screen: nothing is gated behind a step, and "Show all" returns the original single page.
  // What the plan is being built from, for the review step. Rows link back to their own step.
  function renderReview(input) {
    const el = $('cpReview'); if (!el) return;
    const names = Object.fromEntries(searchIndex.map(x => [x.kind + ':' + x.id, x.label]));
    const sel = id => { const e = $(id); return e && e.value ? (e.tagName === 'SELECT' ? e.options[e.selectedIndex]?.text : e.value) : ''; };
    const dash = '<span class="cp-blank">not entered</span>';
    const row = (step, k, v) => '<button type="button" class="cp-revrow" data-go="' + step + '"><span>' + esc(k) + '</span><strong>' + (v || dash) + '</strong></button>';
    const c = lastPlan ? lastPlan.calc : {};
    const condList = (input.conditions || []).map(id => names['cond:' + id] || id);
    const medList = (input.meds || []).map(id => names['med:' + id] || id);
    const airway = ['mallampati', 'ulbt', 'tmd', 'mouth', 'neckCirc'].filter(k => $(k) && $(k).value).length;
    const labs = ['labHgb', 'labK', 'labCr', 'labPlt', 'labInr'].filter(k => $(k) && $(k).value).length;
    el.innerHTML = [
      row(1, 'Age', input.age ? esc(input.age + ' ' + (input.ageUnit === 'months' ? 'months' : 'years')) : ''),
      row(1, 'Sex', esc(sel('sex'))),
      row(1, 'Height and weight', c.heightCm && c.weightKg ? esc(c.heightCm + ' cm, ' + c.weightKg + ' kg') : ''),
      row(1, 'BMI', c.bmi ? esc(c.bmi + ' (' + c.bmiClass + ')') : ''),
      row(2, 'Conditions', condList.length ? esc(condList.join(', ')) : ''),
      row(2, 'Home medications', medList.length ? esc(medList.join(', ')) : ''),
      row(3, 'Procedure', esc(input.surgeryId === 'other' ? input.surgeryOther : sel('surgeryId'))),
      row(3, 'Emergency', input.emergency ? 'Yes' : ''),
      row(4, 'Airway exam', airway ? esc(airway + ' of 5 fields entered') : ''),
      row(4, 'Dentition', esc(sel('dentition'))),
      row(4, 'Labs', labs ? esc(labs + ' entered') : ''),
      row(4, 'ASA', lastPlan ? esc(lastPlan.asa.label + (lastPlan.asa.overridden ? ' (your override)' : ' (suggested)')) : ''),
    ].join('');
  }

  // A one-line read-out of the step you are on, so you can see the effect without scrolling
  // to the plan. Follie puts the airway score inside the airway step; same idea, one element.
  function stepStatus(step) {
    const el = $('cpStepStat'); if (!el || !lastPlan) return;
    const c = lastPlan.calc;
    let t = '';
    if (step === 1) t = c.bmi ? 'BMI ' + c.bmi + ', ' + c.bmiClass + (c.ibw ? ' \u00b7 IBW ' + c.ibw + ' kg' : '') : 'Add height and weight for BMI and dosing weights.';
    else if (step === 2) {
      const n = document.querySelectorAll('[data-cond]:checked').length, mm = document.querySelectorAll('[data-med]:checked').length;
      t = n + (n === 1 ? ' condition' : ' conditions') + ', ' + mm + (mm === 1 ? ' medication' : ' medications')
        + (lastPlan.interactions.length ? ' \u00b7 ' + lastPlan.interactions.length + ' interaction flag' + (lastPlan.interactions.length === 1 ? '' : 's') : '');
    } else if (step === 3) t = lastPlan.surgery ? 'Suggested technique: ' + lastPlan.technique.chosen.label : 'Pick a procedure for a technique and monitors.';
    else if (step === 4) t = 'Predicted airway difficulty: ' + lastPlan.airway.level.toUpperCase() + ' \u00b7 ' + lastPlan.asa.label;
    else if (step === 5) t = lastPlan.flags.length ? lastPlan.flags.length + ' red flag' + (lastPlan.flags.length === 1 ? '' : 's') + ' so far' : 'No red flags from these inputs.';
    el.textContent = t;
    el.hidden = !t;
  }

  // Five-step form. The plan still rebuilds on every input, so stepping is only about what is on
  // screen: nothing is gated behind a step, and "Show all" returns the original single page.
  let goToStep = () => {};
  let currentStep = 1;
  function initSteps() {
    const steps = [...document.querySelectorAll('.cp-step')];
    if (!steps.length) return;
    const dots = [...document.querySelectorAll('.cp-step-dot')];
    const back = $('cpBack'), next = $('cpNext'), all = $('cpAll'), skip = $('cpSkip'), bar = $('cpProgressBar');
    const LAST = steps.length;
    let showAll = false;

    const stat = document.createElement('p');
    stat.className = 'cp-stepstat'; stat.id = 'cpStepStat'; stat.hidden = true;
    stat.setAttribute('aria-live', 'polite');
    $('cpStepWrap')?.append(stat);

    function render() {
      steps.forEach(sec => { sec.hidden = !showAll && sec.dataset.step !== String(currentStep); });
      dots.forEach(d => {
        const n = Number(d.dataset.step);
        d.classList.toggle('is-current', !showAll && n === currentStep);
        d.classList.toggle('is-done', !showAll && n < currentStep);
        d.setAttribute('aria-current', !showAll && n === currentStep ? 'step' : 'false');
      });
      if (bar) bar.style.width = showAll ? '100%' : Math.round((currentStep / LAST) * 100) + '%';
      $('cpSteps').hidden = showAll;
      $('cpStepWrap')?.classList.toggle('flat', showAll);
      back.hidden = showAll || currentStep === 1;
      next.hidden = showAll || currentStep === LAST;
      next.textContent = currentStep === LAST - 1 ? 'Review \u2192' : 'Next \u2192';
      if (skip) skip.hidden = showAll || currentStep >= 3;
      all.textContent = showAll ? 'Back to steps' : 'Show all on one page';
      if (currentStep === LAST && !showAll) renderReview(collect());
      stepStatus(showAll ? 0 : currentStep);
      stat.hidden = showAll || !stat.textContent;
      try { localStorage.setItem('mbu_care_plan_showall', showAll ? '1' : '0'); } catch { /* storage off */ }
    }
    function go(n) {
      currentStep = Math.min(LAST, Math.max(1, n));
      render();
      $('cpStepWrap')?.scrollIntoView({ block: 'nearest' });
    }
    goToStep = go;
    next.addEventListener('click', () => go(currentStep + 1));
    back.addEventListener('click', () => go(currentStep - 1));
    skip?.addEventListener('click', () => go(3));
    all.addEventListener('click', () => { showAll = !showAll; render(); });
    dots.forEach(d => d.addEventListener('click', () => { showAll = false; go(Number(d.dataset.step)); }));
    $('cpReview')?.addEventListener('click', e => {
      const r = e.target.closest('[data-go]');
      if (r) go(Number(r.dataset.go));
    });
    // Respect a saved preference for the flat layout.
    try { showAll = localStorage.getItem('mbu_care_plan_showall') === '1'; } catch { /* storage off */ }
    render();
    refreshStep = render;
  }
  let refreshStep = () => {};

  function printAs(cls) {
    if (cls === 'print-full') document.querySelectorAll('#plan details').forEach(d => { d.dataset.wasOpen = d.open ? '1' : ''; d.open = true; });
    document.body.classList.add(cls);
    const done = () => { document.querySelectorAll('#plan details[data-was-open]').forEach(d => { d.open = !!d.dataset.wasOpen; delete d.dataset.wasOpen; }); document.body.classList.remove(cls); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
    setTimeout(done, 1500);
  }

  async function start() {
    try { await load(); } catch (e) { $('plan').innerHTML = '<p class="cp-flag avoid"><b>ERROR</b>Could not load data: ' + esc(e.message) + '</p>'; return; }
    buildForm();
    $('cpForm').addEventListener('input', update);
    $('cpForm').addEventListener('change', update);
    registerOffline();
    $('printOne').addEventListener('click', () => printAs('print-one'));
    $('printFull').addEventListener('click', () => printAs('print-full'));
    initSearch();
    initSteps();
    $('quizMe').addEventListener('click', toggleQuiz);
    $('coverPlan').addEventListener('click', toggleCover);
    migrateOld(); wireCases(); refreshCases(); update(); syncStatus();
    window.addEventListener('mbu:supabase-status', () => { syncStatus(); refreshCases($('caseSelect').value); });
    window.addEventListener('storage', e => { if (e.key === STORE) refreshCases($('caseSelect').value); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();
