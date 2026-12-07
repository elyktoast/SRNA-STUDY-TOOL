import fs from 'node:fs';import assert from 'node:assert/strict';
const root='equipment/final/';const manifest=JSON.parse(fs.readFileSync(root+'banks.json','utf8'));
assert.equal(manifest.course.id,'equipment');assert.equal(manifest.exam.id,'final');
assert.equal(manifest.banks.length,0,'Equipment Final uses unified Study Studio, not fixed banks');assert.equal(manifest.studio?.sourceMode,'unified');assert.equal(manifest.studio?.topicField,'topic');
assert.equal(manifest.sync.studioStorageKey,'mbu_studio_equipment_final_v1');assert.equal(manifest.uidNamespace,'equipment-final');
assert.deepEqual(manifest.studioSources.map(s=>s.key),['efb1','efb2','efb3','efb4'],'Final sources must keep stable keys so learner history stays attached');
const nameRx=new RegExp(['Mc','Pherson|El','more|Haley\\s+Frank'].join(''),'i'),ids=new Set();let total=0,images=0,ai=0;
for(const src of manifest.studioSources){
 assert.equal(src.format,'canonical');const data=JSON.parse(fs.readFileSync(root+src.data,'utf8'));const questions=data.questions;
 assert.equal(questions.length,src.count,src.key+': manifest count must match question data');assert.equal(data.meta.count,questions.length);
 for(const set of src.sets)assert.ok(questions.some(q=>q.set===set),src.key+': empty declared set '+set);
 for(const q of questions){
  assert.ok(!ids.has(q.id),'Duplicate question id '+q.id);ids.add(q.id);assert.ok(src.sets.includes(q.set),q.id+' undeclared set');
  assert.equal(q.type,'single',q.id+' type');assert.ok(q.stem?.trim(),q.id+' missing stem');assert.ok(q.topic?.trim(),q.id+' missing topic');
  assert.ok(Array.isArray(q.options)&&q.options.length===4,q.id+' needs four options');assert.equal(new Set(q.options.map(o=>o.trim().toLowerCase())).size,4,q.id+' duplicate options');
  assert.ok(Array.isArray(q.answer)&&q.answer.length===1,q.id+' single answer');for(const i of q.answer)assert.ok(Number.isInteger(i)&&i>=0&&i<q.options.length,q.id+' answer out of range');
  assert.ok(q.explanation?.trim(),q.id+' missing explanation');assert.doesNotMatch(q.explanation,/(^|\n)[A-D]: /,q.id+' explanation must not cite option letters because Studio shuffles choices');if(src.aiGenerated){assert.equal(q.aiGenerated,true,q.id+' AI source questions must be labelled');assert.equal(q.sourceTitle,src.sourceTitleContract,q.id+' AI source title');assert.ok((q.citation||'').split('; ').length+(q.alsoSupportedBy||[]).length>=2,q.id+' AI questions cite two or more books');assert.match(q.citation||'',/PDF pp?\. \d+/,q.id+' AI citation needs PDF pages');}else assert.ok(/\b(?:Ch|Appendix) \w+/.test(q.citation||''),q.id+' textbook chapter or appendix citation required');
  if(q.image!==null){images++;assert.match(q.image,/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/,q.id+' invalid image');const bytes=Buffer.from(q.image.split(',')[1],'base64');assert.ok(bytes.subarray(0,4).toString('hex')==='89504e47'||bytes.subarray(0,3).toString('hex')==='ffd8ff',q.id+' image is not a PNG or JPEG');}
  assert.doesNotMatch(JSON.stringify(q),nameRx,q.id+' instructor name');if(src.aiGenerated)ai++;else total++;
 }
}
assert.equal(total,600,'Equipment Final must have 600 questions');assert.ok(images>=20,'Image-based questions are expected in the Final bank');
const page=fs.readFileSync(root+'bank.html','utf8');assert.match(page,/studio\.html/);assert.doesNotMatch(page,/canonical-bank-page\.js/);
const studio=fs.readFileSync(root+'studio.html','utf8');assert.match(studio,/examId:'final'/);assert.match(studio,/studio-loader\.js/);assert.match(studio,/build-bootstrap\.js/);assert.doesNotMatch(studio,/examId:'exam-2'|EXAM 2|1,000|348|500 questions/,'Studio must not carry Exam 2 labels or stale counts');
const dash=fs.readFileSync(root+'index.html','utf8');assert.match(dash,/exam-dashboard\.js/);assert.match(dash,/studio\.html\?mode=adaptive/);assert.match(dash,/600/);
const course=fs.readFileSync('equipment/index.html','utf8');assert.match(course,/href="final\/"/,'Course page must link the Final Exam');assert.doesNotMatch(course,/<h2>Final Exam<\/h2>\s*<p>[^<]*<\/p>\s*<span class="btn">Coming Soon/,'Final Exam card must be active');
assert.ok(fs.readFileSync('equipment/assets/account-statistics.js','utf8').includes("'equipment','final','Equipment Final Exam'"));assert.ok(fs.readFileSync('equipment/assets/admin-panel.js','utf8').includes("'equipment/final'"));assert.ok(fs.readFileSync('equipment/assets/question-search.js','utf8').includes("equipment/final/"));
assert.ok(fs.readFileSync('equipment/assets/studio-cat-pool.js','utf8').includes("{courseId:'equipment',examId:'final'}"),'Adaptive cross-course pool must include the Final');
assert.match(fs.readFileSync('equipment/assets/admin-panel.js','utf8'),/\^efb\[1234\]-/,'Admin report links must resolve every Final source');
assert.ok(ai>0,'AI-Generated Board Review source must not be empty');
console.log(`Equipment Final verified: ${total} unique questions plus ${ai} AI-generated board review questions (${images} with images), answer keys, citations, unified Studio manifest, CAT pool and registrations.`);
