import fs from 'node:fs';import assert from 'node:assert/strict';
const root='equipment/exam-2/';const manifest=JSON.parse(fs.readFileSync(root+'banks.json','utf8'));const data=JSON.parse(fs.readFileSync(root+'questions.json','utf8'));const questions=data.questions;
assert.equal(manifest.course.id,'equipment');assert.equal(manifest.exam.id,'exam-2');assert.equal(questions.length,500,'Original 500 questions must remain unchanged');
const added=manifest.studioSources.slice(1).flatMap(src=>{const data=JSON.parse(fs.readFileSync(root+src.data,'utf8'));const rows=Array.isArray(data)?data:data.questions;assert.equal(rows.length,src.count,'Supplemental source count mismatch');return rows.map(q=>({...q,__source:src.key}));});assert.equal(added.length,500,'Expected 500 additional questions');assert.equal(questions.length+added.length,1000,'Expected 1000 total Exam 2 questions');assert.equal(new Set([...questions.map(q=>'e2b1-'+q.id),...added.map(q=>q.__source+'-'+q.id)]).size,1000,'Duplicate question UID');assert.equal(new Set(questions.map(q=>q.id)).size,500);
assert.equal(manifest.banks.length,0,'Equipment Exam 2 uses unified Study Studio, not fixed banks');assert.equal(manifest.studio?.sourceMode,'unified');assert.equal(manifest.studio?.topicField,'topic');assert.equal(manifest.studioSources[0].data,'questions.json');assert.equal(manifest.studioSources[0].count,500);assert.equal(manifest.sync.studioStorageKey,'mbu_studio_equipment_exam-2_v1');
for(let set=1;set<=5;set++)assert.equal(questions.filter(q=>q.set===set).length,100);for(let set=6;set<=10;set++)assert.equal(added.filter(q=>q.set===set).length,100);
for(const q of questions){assert.ok(q.stem?.trim(),q.id+' missing stem');assert.ok(Array.isArray(q.options)&&q.options.length>=2,q.id+' invalid options');assert.ok(Array.isArray(q.answer)&&q.answer.length>0,q.id+' invalid answers');assert.equal(new Set(q.answer).size,q.answer.length,q.id+' duplicate answers');for(const i of q.answer)assert.ok(Number.isInteger(i)&&i>=0&&i<q.options.length,q.id+' answer out of range');if(q.image)assert.match(q.image,/^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/,q.id+' invalid image');assert.doesNotMatch(JSON.stringify(q),new RegExp(['Mc','Pherson|El','more|Haley\\s+Frank'].join(''),'i'),q.id+' instructor name');}
assert.equal(added.filter(q=>!!q.image).length,85,'Expected 85 image-linked new questions');assert.equal(new Set(added.filter(q=>q.image).map(q=>q.image)).size,27,'Expected 27 distinct images matched to questions');for(const q of added){assert.ok(q.stem?.trim(),q.id+' missing stem');assert.ok(Array.isArray(q.options)&&q.options.length>=2,q.id+' missing options');assert.ok(Array.isArray(q.answer)&&q.answer.length>0,q.id+' missing answer');for(const i of q.answer)assert.ok(Number.isInteger(i)&&i>=0&&i<q.options.length,q.id+' invalid answer');if(q.image){assert.ok(q.image.startsWith('data:image/png;base64,'),q.id+' broken image link');assert.equal(Buffer.from(q.image.split(',')[1],'base64').subarray(0,8).toString('hex'),'89504e470d0a1a0a',q.id+' invalid PNG signature');}assert.doesNotMatch(JSON.stringify(q),new RegExp(['Mc','Pherson|El','more|Haley\\s+Frank'].join(''),'i'),q.id+' instructor name');}
const page=fs.readFileSync(root+'bank.html','utf8');assert.match(page,/studio\.html/,'Old bank URLs should link to Studio');assert.doesNotMatch(page,/canonical-bank-page\.js/,'Old bank runtime should not start');const cachedBankRuntime=fs.readFileSync('equipment/assets/canonical-bank-page.js','utf8');assert.match(cachedBankRuntime,/manifest\.exam\?\.id==='exam-2'/,'Cached legacy Exam 2 bank HTML must be recovered');assert.match(cachedBankRuntime,/location\.replace\(target\.href\)/,'Legacy bank must redirect to Study Studio');const studio=fs.readFileSync(root+'studio.html','utf8');assert.match(studio,/studio-loader\.js/);assert.match(studio,/build-bootstrap\.js/);
console.log('Equipment Exam 2 verified: 1000 unique questions, answer keys, images, names, unified Studio manifest and legacy redirect.');

const hybrid=fs.readFileSync(root+'studio.html','utf8');
for(const id of ['exam2QuizBuilder','exam2Progress','exam2TopicSearch','exam2TopicStatus','topicChecks','adaptiveToggle','adaptiveScope','analyticsSummary','reportN']) assert.ok(hybrid.includes('id="'+id+'"'),'Hybrid UI missing '+id);
for(const action of ["startMode('missed')","startMode('flagged')","startMode('smart')","startMode('due')","startMode('custom')"])assert.ok(hybrid.includes(action),'Hybrid UI missing '+action);
assert.match(hybrid,/MutationObserver\(updateExam2Ui\)/,'Topic search must refresh after async question loading');
assert.ok(hybrid.includes('id="exam2MatchCount"'),'Live matching count required');assert.ok(hybrid.includes('id="exam2AdaptiveNote"'),'Adaptive guidance required');assert.ok(hybrid.includes('resumeActiveRow'),'Resume session styling required');

for(const id of ['exam2UnseenCount']) assert.ok(hybrid.includes('id="'+id+'"'),'Missing '+id);
for(const token of ['data-exam2-count="10"','data-exam2-count="25"','data-exam2-count="50"','data-exam2-count="100"','exam2-topic-mastery'])assert.ok(hybrid.includes(token),'Missing quiz preset/mastery feature: '+token);

assert.match(hybrid,/MBUStudyIntelligence\?\.questionStats/,'Topic stats must use revision-aware history');assert.match(hybrid,/attributeFilter:\['aria-busy','class'\]/,'Metrics refresh on home lifecycle');assert.match(hybrid,/input\.disabled=cross/,'Cross-course adaptive must disable course topic controls');

const adminStats=fs.readFileSync('equipment/assets/account-statistics.js','utf8');assert.ok(adminStats.includes("'equipment','exam-2','Equipment Exam 2'"),'Admin account statistics inventory must include Exam 2');
const adminPanel=fs.readFileSync('equipment/assets/admin-panel.js','utf8');assert.ok(adminPanel.includes("['equipment','exam-2']"),'Admin report resolver must include Exam 2');assert.ok(adminPanel.includes('data-e2-inventory')&&adminPanel.includes('data-all-inventory'),'Admin overview must visibly show live question counts');
const crossCat=fs.readFileSync('tests/e2e/cross-course-cat.spec.js','utf8');assert.match(crossCat,/10100/,'Cross-course CAT tests must reflect 10100 questions (9000, the 600-question Equipment Final and the 500-question Basic Principles Final)');
assert.match(fs.readFileSync(root+'index.html','utf8'),/1,000-question/,'Dashboard must advertise 1000 questions');

for(const key of ['data-e2-view="builder"','data-e2-view="quick"','data-e2-view="progress"','function fitExam2Viewport','document.documentElement.clientHeight-bounds.top','overscroll-behavior:contain','data-e2-active="builder"'])assert.ok(hybrid.includes(key),'Missing viewport-fit tabbed workspace: '+key);


// Textbook citation verification currently covers the audited 250-question supplemental file.
// The remaining 750 questions have not completed textbook verification; do not imply otherwise.
const citedQuestions=JSON.parse(fs.readFileSync(root+'questions-set2-2.json','utf8')).questions;
assert.equal(citedQuestions.length,250,'Verified supplemental citation audit must cover 250 questions');
for(const q of citedQuestions){
 assert.ok(/^(?:Ehrenwerth, Eisenkraft, & Berry \(2021\)|Elisha, Heiner, & Nagelhout \(2023\))/.test(q.citation||'')&&(q.citation||'').includes('Ch'),'Textbook chapter citation required for '+q.id);
 assert.doesNotMatch(q.citation||'',/slides?\s*\d+/i,'Slide citation remains for '+q.id);
 if(q.topic==='Respiratory monitoring')assert.ok(!String(q.explanation||'').toLowerCase().includes(['fr','anck'].join('')),'Instructor surname remains in explanation '+q.id);
}
