import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
const view=createRequire(import.meta.url)('../equipment/assets/rationale-view.js');

const q={uid:'x',opts:['None; all require an open approach','Only Roux-en-Y gastric bypass','RYGB, gastric banding, sleeve and VBG','Only adjustable gastric banding'],ans:[2],
 exp:'The Core Concept: Laparoscopy is standard for bariatric surgery.\n\nWhy the Correct Answer Wins: All four can be done laparoscopically.\n\nThe Trap Identified: Complex bypass seems to need open surgery.\n\nWhy the Other Choices Are Wrong:\n- None; all require an open approach: Each is routinely laparoscopic.\n- Only Roux-en-Y gastric bypass: Bypass is one of several.\n- Only adjustable gastric banding: Banding is one of several.',
 src:'Barash, Cullen, Stoelting, et al. (2024). Clinical Anesthesia (9th ed.), PDF p. 3846; Gropper et al. (2025). Miller\'s Anesthesia (10th ed.), PDF p. 5000',
 also:['Nagelhout (7th ed.), PDF p. 1100']};

test('sections, letters and every source are rendered',()=>{
 const html=view.render(q,{ok:false,selected:[1]});
 assert.match(html,/Incorrect\.<\/b> You chose B\. The answer is C\./);
 assert.match(html,/Key concept<\/h4><p class="rx-p">Laparoscopy is standard/);
 assert.match(html,/Why C is correct/);
 assert.match(html,/Common trap/);
 assert.match(html,/<span class="rx-l">A<\/span><div><b>None; all require an open approach<\/b> <span>Each is routinely laparoscopic\.<\/span>/);
 assert.equal((html.match(/<li>/g)||[]).length,3+3);
 assert.match(html,/Also supports the answer:<\/span> Nagelhout/);
 assert.doesNotMatch(html,/Why the Correct Answer Wins/);
});

test('Studio keeps the main citation in its own line and lists only extra supporting books',()=>{
 const html=view.render(q,{ok:true,citations:false});
 assert.doesNotMatch(html,/Clinical Anesthesia \(9th ed\.\)/);
 assert.match(html,/Source<\/h4>.*Also supports the answer:<\/span> Nagelhout/s);
 assert.doesNotMatch(view.render({...q,also:[]},{ok:true,citations:false}),/rx-src/);
});

test('text is escaped and plain explanations still show',()=>{
 const html=view.render({uid:'y',opts:['a','b'],ans:[0],exp:'First <b>idea</b>.\n\nSecond idea.',src:''},{ok:true});
 assert.match(html,/Correct\./);
 assert.match(html,/First &lt;b&gt;idea&lt;\/b&gt;\./);
 assert.equal((html.match(/rx-p/g)||[]).length,2);
});

test('matching questions get no answer letters',()=>{
 const html=view.render({uid:'m',opts:[],ans:[],matching:{},exp:'Pairs.',src:''},{ok:false});
 assert.match(html,/Incorrect\.<\/b><\/p>/);
});
