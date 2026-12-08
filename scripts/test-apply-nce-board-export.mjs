import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';import {execFileSync} from 'node:child_process';
// The daily refresh applies a staging export to the NCE course; check it in a scratch copy.
const repo=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'nce-apply-'));
for(const f of ['nce/board-questions/questions.json','nce/board-questions/banks.json','nce/board-questions/studio.html','tests/e2e/nce-board-questions.spec.js','equipment/build.json']){
 fs.mkdirSync(path.join(dir,path.dirname(f)),{recursive:true});fs.copyFileSync(path.join(repo,f),path.join(dir,f));}
const run=(file,build='b')=>execFileSync('node',[path.join(repo,'scripts/apply-nce-board-export.mjs'),file,build],{cwd:dir,encoding:'utf8'}).trim();
const live=JSON.parse(fs.readFileSync(path.join(dir,'nce/board-questions/questions.json'),'utf8'));
const write=(data,name)=>{const p=path.join(dir,name);fs.writeFileSync(p,JSON.stringify(data));return p;};
assert.equal(run(write(live,'same.json')),'unchanged','An identical export changes nothing');
const grown={...live,meta:{...live.meta,left_out:[{draft_id:'x',reason:'r'}]},questions:[...live.questions,{...live.questions[0],id:'NCE-ffffffff',stagingDraftId:'ffffffff'}]};
grown.count=grown.questions.length;
assert.match(run(write(grown,'grown.json'),'build-2'),/added 1, removed 0/);
const after=JSON.parse(fs.readFileSync(path.join(dir,'nce/board-questions/questions.json'),'utf8'));
assert.equal(after.count,live.count+1);assert.equal(after.meta.left_out_count,1);assert.equal('left_out' in after.meta,false);
assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'nce/board-questions/banks.json'),'utf8')).studioSources[0].count,live.count+1);
assert.match(fs.readFileSync(path.join(dir,'nce/board-questions/studio.html'),'utf8'),new RegExp(`${live.count+1} questions available`));
assert.match(fs.readFileSync(path.join(dir,'tests/e2e/nce-board-questions.spec.js'),'utf8'),new RegExp(`total:${live.count+1},`));
assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'equipment/build.json'),'utf8')).build,'build-2');
const shrunk={...live,questions:live.questions.slice(0,Math.floor(live.count/2))};shrunk.count=shrunk.questions.length;
assert.throws(()=>run(write(shrunk,'shrunk.json')),'A refresh may not cut the course by more than a quarter');
fs.rmSync(dir,{recursive:true,force:true});
console.log('NCE export apply verified: unchanged, grow and shrink guard.');
