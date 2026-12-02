import fs from 'node:fs';import assert from 'node:assert/strict';
const root='basic-principles/final/';const manifest=JSON.parse(fs.readFileSync(root+'banks.json','utf8'));
assert.equal(manifest.course.id,'basic-principles');assert.equal(manifest.exam.id,'final');
assert.equal(manifest.banks.length,0,'Basic Principles Final uses unified Study Studio, not fixed banks');assert.equal(manifest.studio?.sourceMode,'unified');assert.equal(manifest.studio?.emptyTopicsMeansAll,true,'Custom quizzes with no topic picked must use the whole Final');
assert.equal(manifest.sync.studioStorageKey,'mbu_studio_basic-principles_final_v1');assert.equal(manifest.uidNamespace,'bpf');
const keys=['bpf-geriatric','bpf-laparoscopic-robotic','bpf-ent-eye-laser','bpf-fluids-blood','bpf-ortho-podiatry','bpf-obesity','bpf-immune'];
assert.deepEqual(manifest.studioSources.map(s=>s.key),keys,'Final sources must keep stable keys so learner history stays attached');
assert.deepEqual(manifest.contentTaxonomy.sourceTitles,manifest.studioSources.map(s=>s.sourceTitleContract));
const nameRx=new RegExp(['Mc','Pherson|El','more|Haley\\s+Frank|Ac','ord|\\bTi','ce\\b|Dr\\.? St','one|Wal','lace'].join(''),'i'),ids=new Set();let total=0,images=0;
for(const src of manifest.studioSources){
 assert.equal(src.format,'canonical');const data=JSON.parse(fs.readFileSync(root+src.data,'utf8'));const questions=data.questions;
 assert.equal(questions.length,src.count,src.key+': manifest count must match question data');assert.equal(data.meta.count,questions.length);assert.ok(questions.length>=40,src.key+': each lecture needs real coverage');
 for(const q of questions){
  assert.ok(!ids.has(q.id),'Duplicate question id '+q.id);ids.add(q.id);assert.ok(src.sets.includes(q.set),q.id+' undeclared set');
  assert.equal(q.sourceTitle,src.sourceTitleContract,q.id+' sourceTitle must match its lecture');
  assert.equal(q.type,'single',q.id+' type');assert.ok(q.stem?.trim(),q.id+' missing stem');assert.ok(q.topic?.trim(),q.id+' missing topic');
  assert.ok(Array.isArray(q.options)&&q.options.length===4,q.id+' needs four options');assert.equal(new Set(q.options.map(o=>o.trim().toLowerCase())).size,4,q.id+' duplicate options');
  assert.ok(Array.isArray(q.answer)&&q.answer.length===1,q.id+' single answer');for(const i of q.answer)assert.ok(Number.isInteger(i)&&i>=0&&i<4,q.id+' answer out of range');
  assert.ok(q.explanation?.trim(),q.id+' missing explanation');assert.doesNotMatch(q.explanation,/(^|\n)[A-D]: /,q.id+' explanation must not cite option letters because Studio shuffles choices');
  assert.match(q.citation||'',/\(20\d\d\)\..*\bCh \d+/,q.id+' textbook chapter citation required');
  if(q.image!==null){images++;assert.match(q.image,/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/,q.id+' invalid image');const bytes=Buffer.from(q.image.split(',')[1],'base64');assert.equal(bytes.subarray(0,4).toString('hex'),'89504e47',q.id+' image is not a PNG');}
  assert.doesNotMatch(JSON.stringify(q),nameRx,q.id+' instructor name');total++;
 }
}
assert.equal(total,600,'Basic Principles Final must have 600 questions');assert.ok(images>=15,'Image-based questions are expected in the Final bank');
const answerSpread=[0,0,0,0];for(const src of manifest.studioSources)for(const q of JSON.parse(fs.readFileSync(root+src.data,'utf8')).questions)answerSpread[q.answer[0]]++;assert.ok(Math.min(...answerSpread)>=60,'Answer keys must be spread across positions');
const page=fs.readFileSync(root+'bank.html','utf8');assert.match(page,/studio\.html/);assert.doesNotMatch(page,/canonical-bank-page\.js/);
const studio=fs.readFileSync(root+'studio.html','utf8');assert.match(studio,/courseId:'basic-principles'/);assert.match(studio,/examId:'final'/);assert.match(studio,/studio-loader\.js/);assert.match(studio,/\.\.\/\.\.\/equipment\/assets\/build-bootstrap\.js/);assert.doesNotMatch(studio,/EQUIPMENT FINAL|Equipment Final|examId:'exam-2'|EXAM 2|357 questions|348|500-question/,'Studio must not carry Equipment labels or stale counts');
const dash=fs.readFileSync(root+'index.html','utf8');assert.match(dash,/exam-dashboard\.js/);assert.match(dash,/studio\.html\?mode=adaptive/);assert.match(dash,/600/);assert.match(dash,/examId:'final'/);assert.doesNotMatch(dash,/Equipment Final/);
const course=fs.readFileSync('basic-principles/index.html','utf8');assert.match(course,/href="final\/"/,'Course page must link the Final Exam');assert.doesNotMatch(course,/<h2>Final Exam<\/h2>\s*<p>[^<]*<\/p>\s*<span class="btn">Coming Soon/,'Final Exam card must be active');
assert.ok(fs.readFileSync('equipment/assets/account-statistics.js','utf8').includes("'basic-principles','final','Basic Principles Final Exam'"));assert.ok(fs.readFileSync('equipment/assets/admin-panel.js','utf8').includes("'basic-principles/final'"));assert.ok(fs.readFileSync('equipment/assets/question-search.js','utf8').includes("basic-principles/final/"));
assert.ok(fs.readFileSync('equipment/assets/studio-cat-pool.js','utf8').includes("{courseId:'basic-principles',examId:'final'}"),'Adaptive cross-course pool must include the Basic Principles Final');
assert.match(fs.readFileSync('equipment/assets/admin-panel.js','utf8'),/\^bpf-/,'Admin report links must resolve Basic Principles Final sources');
console.log(`Basic Principles Final verified: ${total} unique questions (${images} with images), answer keys, citations, unified Studio manifest, CAT pool and registrations.`);
