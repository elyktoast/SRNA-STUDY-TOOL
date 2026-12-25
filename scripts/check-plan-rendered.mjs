// Walk a built plan, collect every substantive text value with its path, then
// compare against what the page actually renders. Anything present in the data
// and absent from the screen is computed-then-discarded: the bug class that has
// now bitten three times (kinetics peaks, rule pages, alternative reasoning).
// Playwright rather than puppeteer-core: this script used to import puppeteer by absolute
// path from one particular workspace and launch /usr/bin/google-chrome, so it could not run
// in CI or on anyone else's machine, which is most of why it never made it into a workflow.
// The repo already depends on @playwright/test and CI already installs chromium for e2e.
import { chromium } from '@playwright/test';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const E = require(new URL('../care-plan/assets/care-plan-engine.js', import.meta.url).pathname);
const fs = require('fs');
const j = f => JSON.parse(fs.readFileSync(new URL('../care-plan/data/' + f, import.meta.url).pathname));
const c = j('conditions.json');
const data = { conditions: c.conditions, systems: c.systems, surgeries: j('surgeries.json').surgeries,
  rules: j('rules.json').rules, sources: j('sources.json').sources, medClasses: j('med-classes.json').medClasses,
  drugs: j('drugs.json').drugs, physiology: j('physiology.json') };

// Paths that are legitimately not rendered as text.
// Paths that are legitimately not rendered as raw text. Source ids render as
// organization names via cite(), tags and ids are internal routing, and the
// pediatric weights panel correctly suppresses the adult IBW note.
// Paths legitimately absent from the rendered text: source ids render as
// organization names via cite(), raw dose floats are rounded for display, and
// ids and tags are internal routing.
const SKIP = /(^|\.)(id|ids|drugId|sourceIds|src|weightSrc|kineticSrc|peakNotStatedSrc|level|system|tags?|unit|ageUnit)(\[\d+\])?$/;
const SKIP_PATH = /^drugs\[\d+\]\.dose\.(lo|hi)$/;
// 'Alternative.' is a ranking marker, not an indication note, and is deliberately
// not printed on the dose row.
const SKIP_VALUE = /^Alternative\.$/;
const cases = [
  ['lap_chole', { age:'58', sex:'male', height:'178', weight:'88', surgeryId:'lap_chole', conditions:['copd','gerd'], meds:['acei_arb','statin'] }],
  ['tka',       { age:'68', sex:'female', height:'165', weight:'82', surgeryId:'tka', conditions:['afib'], meds:['doac_apixaban'] }],
  ['cesarean',  { age:'31', sex:'female', height:'163', weight:'90', surgeryId:'cesarean', conditions:['preeclampsia'], meds:[] }],
  ['tonsillectomy_ped', { age:'4', sex:'male', height:'102', weight:'17', surgeryId:'tonsillectomy_ped', conditions:['osa'], meds:[] }],
  ['turp',      { age:'74', sex:'male', height:'175', weight:'80', surgeryId:'turp', conditions:['ckd'], meds:['beta_blocker'] }],
];

const walk = (o, path, out) => {
  if (o == null) return;
  if (Array.isArray(o)) { o.forEach((v, i) => walk(v, path + '[' + i + ']', out)); return; }
  if (typeof o === 'object') { for (const k of Object.keys(o)) walk(o[k], path ? path + '.' + k : k, out); return; }
  const s = String(o);
  if (typeof o === 'boolean') return;
  if (s.length < 12) return;                       // too short to match reliably
  if (SKIP.test(path) || SKIP_PATH.test(path) || SKIP_VALUE.test(s.trim())) return;
  out.push({ path, value: s });
};

// A dead server and a real orphan both used to exit 1, which made this useless as a
// gate: a connection error read as "everything renders fine, no wait, it failed".
try {
  const ping = await fetch('http://127.0.0.1:8765/care-plan/index.html', { method: 'HEAD' });
  if (!ping.ok) throw new Error('HTTP ' + ping.status);
} catch (e) {
  console.error('CANNOT REACH the local server at 127.0.0.1:8765 (' + e.message + ').');
  console.error('Start it from the repo root:  python3 -m http.server 8765');
  console.error('This is a harness failure, NOT a passing or failing render check.');
  process.exit(2);
}

// Prefer Playwright's own browser, which CI installs for the e2e shard. Fall back to a
// system Chrome so the script also runs on a machine that has not downloaded one; set
// CHROME_PATH to point at a specific binary. Without a fallback this exits 2 as a harness
// failure, which is the distinction that keeps "server or browser missing" from being
// reported as "a value went missing from the page".
async function launch() {
  const tried = [];
  try { return await chromium.launch({ args: ['--no-sandbox'] }); }
  catch (e) { tried.push('bundled chromium: ' + e.message.split('\n')[0]); }
  const candidates = [process.env.CHROME_PATH, '/usr/bin/google-chrome',
    '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  for (const executablePath of candidates) {
    try { return await chromium.launch({ executablePath, args: ['--no-sandbox'] }); }
    catch (e) { tried.push(executablePath + ': ' + e.message.split('\n')[0]); }
  }
  console.error('CANNOT LAUNCH a browser. Tried:\n  ' + tried.join('\n  '));
  console.error('Install one with:  npx playwright install chromium');
  console.error('or point CHROME_PATH at an existing Chrome.');
  process.exit(2);
}
const b = await launch();
const pg = await b.newPage();
await pg.setViewportSize({ width: 1280, height: 1200 });
await pg.goto('http://127.0.0.1:8765/care-plan/index.html', { waitUntil: 'networkidle' });
await new Promise(r => setTimeout(r, 1000));
await pg.evaluate(() => { document.documentElement.removeAttribute('data-mbu-boot'); document.getElementById('srna-legal-gate')?.remove(); });

const byPath = new Map();
for (const [name, input] of cases) {
  const plan = E.buildPlan({ ...input, airway: {} }, data);
  const vals = []; walk(plan, '', vals);
  await pg.evaluate(i => {
    const set = (id, v) => { const e = document.getElementById(id); if (!e) return;
      e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
    set('age', i.age); set('sex', i.sex); set('height', i.height); set('weight', i.weight); set('surgeryId', i.surgeryId);
    for (const cid of i.conditions) { const cb = document.querySelector('input[data-cond="' + cid + '"]'); if (cb && !cb.checked) cb.click(); }
    for (const m of i.meds) { const cb = document.querySelector('input[data-med="' + m + '"]'); if (cb && !cb.checked) cb.click(); }
  }, input);
  await new Promise(r => setTimeout(r, 800));
  // Open every drawer so collapsed content counts as rendered.
  await pg.evaluate(() => document.querySelectorAll('#plan details').forEach(d => d.open = true));
  const text = await pg.evaluate(() => document.getElementById('plan').textContent.replace(/\s+/g, ' '));
  const norm = s => s.replace(/\s+/g, ' ').trim();
  for (const v of vals) {
    const needle = norm(v.value).slice(0, 40);
    if (!text.includes(needle)) {
      if (v.path === 'calc.ibwNote' && plan.ped) continue;   // peds panel suppresses it by design
      const key = v.path.replace(/\[\d+\]/g, '[]');
      if (!byPath.has(key)) byPath.set(key, { n: 0, sample: norm(v.value).slice(0, 100), where: name });
      byPath.get(key).n++;
    }
  }
  // reset checkboxes for next case
  await pg.evaluate(() => document.querySelectorAll('#plan, input:checked').forEach(() => {}));
  await pg.evaluate(() => document.querySelectorAll('input[type=checkbox]:checked').forEach(cb => cb.click()));
}
await b.close();
const rows = [...byPath.entries()].sort((a, bb) => bb[1].n - a[1].n);
console.log('Plan fields never rendered (' + rows.length + ' distinct paths):\n');
for (const [p, v] of rows) console.log('  ' + p + '  (x' + v.n + ', e.g. ' + v.where + ')\n      "' + v.sample + '"');
if (!rows.length) console.log('  none: every substantive value the engine computes reaches the screen.');
process.exit(rows.length ? 1 : 0);
