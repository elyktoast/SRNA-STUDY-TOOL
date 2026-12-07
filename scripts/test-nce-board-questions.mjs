import fs from 'node:fs';import assert from 'node:assert/strict';
// NCE Board Questions: AI-generated questions that passed every staging check, sorted by NCE domain.
const root='nce/board-questions/';const manifest=JSON.parse(fs.readFileSync(root+'banks.json','utf8'));
assert.equal(manifest.course.id,'nce');assert.equal(manifest.exam.id,'board-questions');
assert.equal(manifest.banks.length,0,'NCE Board Questions open straight into Study Studio');assert.equal(manifest.studio?.sourceMode,'unified');
assert.equal(manifest.sync.studioStorageKey,'mbu_studio_nce_board_questions_v1');assert.equal(manifest.uidNamespace,'nce-board-questions');
assert.deepEqual(manifest.studioSources.map(s=>s.key),['nce1'],'Source key stays stable so learner history stays attached');
const domains=['Domain I: Basic Sciences','Domain II: Equipment, Instrumentation, and Technology','Domain III: General Principles of Anesthesia','Domain IV: Surgical Procedures and Special Populations'];
const ids=new Set(),answers=new Set();let total=0;
for(const src of manifest.studioSources){
 const data=JSON.parse(fs.readFileSync(root+src.data,'utf8')),questions=data.questions;
 assert.equal(questions.length,src.count,'manifest count must match question data');assert.equal(data.meta.count,questions.length);
 for(const set of src.sets)assert.ok(questions.some(q=>q.set===set),'empty declared set '+set);
 for(const q of questions){
  assert.ok(!ids.has(q.id),'Duplicate id '+q.id);ids.add(q.id);assert.match(q.id,/^NCE-\d{3}$/);
  assert.ok(src.sets.includes(q.set),q.id+' undeclared set');assert.equal(q.topic,domains[q.set-1],q.id+' topic must be its NCE domain');
  assert.equal(q.aiGenerated,true,q.id+' must be labelled AI-generated');assert.equal(q.sourceTitle,src.sourceTitleContract);
  assert.equal(q.type,'single');assert.ok(q.stem?.trim()&&q.subtopic?.trim(),q.id+' stem and subtopic');
  assert.ok(Array.isArray(q.options)&&q.options.length===4,q.id+' needs four options');assert.equal(new Set(q.options.map(o=>o.trim().toLowerCase())).size,4,q.id+' duplicate options');
  assert.ok(Array.isArray(q.answer)&&q.answer.length===1&&q.answer[0]>=0&&q.answer[0]<4,q.id+' single answer');
  const tested=q.subtopic+'|'+q.options[q.answer[0]].toLowerCase();assert.ok(!answers.has(tested),q.id+' repeats a tested answer within its subtopic');answers.add(tested);
  assert.ok(q.explanation?.includes('Why the Correct Answer Wins:'),q.id+' explanation sections');assert.doesNotMatch(q.explanation,/(^|\n)[A-D]: /,q.id+' no option letters (Studio shuffles)');
  assert.doesNotMatch(q.explanation,/\b(?:Barash|Miller|Nagelhout|Stoelting|Ehrenwerth|Hines|Flood|Jaffe)(?:'s)? (?:states|notes|says|reports|describes)\b/i,q.id+' explanation credits one book in the sentence');
  assert.match(q.citation||'',/PDF pp?\. \d+/,q.id+' citation needs PDF pages');total++;
 }
}
const studio=fs.readFileSync(root+'studio.html','utf8');assert.match(studio,/courseId:'nce'/);assert.match(studio,/examId:'board-questions'/);assert.match(studio,/studio-loader\.js/);assert.match(studio,/src="\.\.\/\.\.\/equipment\/assets\/build-bootstrap\.js"/,'Shared assets live under equipment/assets');assert.doesNotMatch(studio,/600|Final Exam pool/,'No Equipment Final labels');
assert.match(fs.readFileSync('index.html','utf8'),/href="nce\/board-questions\/studio\.html"/,'Home page course card opens Study Studio directly');
assert.match(fs.readFileSync('nce/index.html','utf8'),/board-questions\/studio\.html/);
for(const [file,token] of [['account-statistics.js',"'nce','board-questions'"],['question-search.js','nce/board-questions/'],['course-context.js',"'nce':{label:'NCE Board Questions',exam:'board-questions'}"],['build-bootstrap.js',"'nce/'"],['admin-panel.js',"/^nce1-/i"]])
 assert.ok(fs.readFileSync('equipment/assets/'+file,'utf8').includes(token),file+' must register NCE Board Questions');
console.log(`NCE Board Questions verified: ${total} AI-generated questions across ${manifest.studioSources[0].sets.length} NCE domains.`);
