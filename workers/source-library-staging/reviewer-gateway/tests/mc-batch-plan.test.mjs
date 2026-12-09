import assert from 'node:assert/strict';
import test from 'node:test';
import {closedFocuses, coverage, evidenceLimit, focusCap, missLimit, uncoveredMissLimit, newSlot, nextReplacementFocus, prepare, saturatedDuplicates} from '../src/mc-batch.js';

const job = topic => ({topic,format:'MC',textbook_id:'book'});
const batch = (topics, extra=[]) => {
 const items = topics.map(topic => newSlot(job(topic)));
 for (const [focus,fields] of extra) items.push({...newSlot(items[focus].request,focus),...fields});
 return {initialJobCount:topics.length,items};
};

test('keeps the original round-robin order when no focus is saturated', () => {
 const state = batch(['a','b','c']);
 const picks = [];
 for (let index = 0; index < 6; index++) {
  const focus = nextReplacementFocus(state);
  picks.push(focus);
  state.items.push(newSlot(state.items[focus].request,focus));
 }
 assert.deepEqual(picks,[0,1,2,0,1,2]);
});

test('identical topics in separate initial jobs stay separate focuses', () => {
 const state = batch(['same','same','other']);
 state.items[2].status = 'held';
 assert.equal(nextReplacementFocus(state),0);
});

test('skips a focus after repeated duplicate flags and prefers fewer attempts', () => {
 const state = batch(['a','b','c']);
 state.items[0].duplicate = true;
 state.items.push({...newSlot(state.items[0].request,0),duplicate:true});
 // Focus 0 has two duplicate flags; the next pick must avoid it.
 assert.notEqual(nextReplacementFocus(state),0);
 const picks = [];
 for (let index = 0; index < 4; index++) {
  const focus = nextReplacementFocus(state);
  picks.push(focus);
  state.items.push(newSlot(state.items[focus].request,focus));
 }
 assert.equal(picks.includes(0),false);
 assert.equal(saturatedDuplicates,2);
});

test('a single duplicate flag lowers priority without excluding the focus', () => {
 const state = batch(['a','b'],[[1,{}]]);
 state.items[0].duplicate = true;
 // a: 1 attempt + 1 duplicate; b: 2 attempts. Tie keeps rotation order.
 assert.equal(nextReplacementFocus(state),1);
 state.items.push(newSlot(state.items[1].request,1));
 assert.equal(nextReplacementFocus(state),0);
});

test('falls back to every focus when all are saturated', () => {
 const state = batch(['a','b'],[[0,{duplicate:true}],[1,{duplicate:true}]]);
 state.items[0].duplicate = true;
 state.items[1].duplicate = true;
 assert.ok([0,1].includes(nextReplacementFocus(state)));
});

test('legacy slots without a focus count toward their initial job by position', () => {
 const state = batch(['a','b']);
 state.items.push({...newSlot(state.items[0].request),duplicate:true});
 // The legacy slot at position 2 is outside the initial range and ignored.
 assert.equal(nextReplacementFocus(state),1);
});

test('uncovered topics get replacements first, then productive objectives', () => {
 const outline = (topic,objective) => ({topic,objective,format:'MC',textbook_id:'book'});
 const items = [newSlot(outline('monitor','II.C.4')),newSlot(outline('block','I.C.4')),newSlot(outline('spinal','III.I.4'))];
 items[0] = {...items[0],status:'held',duplicate:true};
 items[1] = {...items[1],status:'held'};
 items[2] = {...items[2],status:'ready',accepted:true};
 const state = {initialJobCount:3,items};
 // Goals: every slide gets a question, so a topic with nothing accepted comes first,
 // the one with fewer attempts and duplicate flags among them.
 assert.equal(nextReplacementFocus(state),1);
 state.items.push({...newSlot(items[1].request,1),status:'ready',accepted:true});
 state.items.push({...newSlot(items[0].request,0),status:'ready',accepted:true});
 // Everything covered: the objective with the best acceptance share wins again.
 state.items.push({...newSlot(items[0].request,0),status:'held'},{...newSlot(items[0].request,0),status:'held'});
 assert.notEqual(nextReplacementFocus(state),0);
});

test('a focus at its accepted cap stops taking replacements', () => {
 const state = batch(['methohexital','propofol','etomidate']);
 state.requested = 3;
 assert.equal(focusCap(state),2);
 for (const item of state.items) {item.status = 'held';}
 state.items[0].status = 'ready'; state.items[0].accepted = true;
 state.items.push({...newSlot(state.items[0].request,0),status:'ready',accepted:true});
 // Focus 0 is the only productive one but already holds 2 accepted questions.
 for (let index = 0; index < 4; index++) {
  const focus = nextReplacementFocus(state);
  assert.notEqual(focus,0);
  state.items.push({...newSlot(state.items[focus].request,focus),status:'held'});
 }
});

test('the cap scales with batch size and lecture bullets', () => {
 assert.equal(focusCap({initialJobCount:60,requested:100}),3);
 assert.equal(focusCap({initialJobCount:28,requested:25}),2);
 assert.equal(focusCap({initialJobCount:10,requested:50}),8);
});

test('when every focus is capped, replacements still continue', () => {
 const state = batch(['a','b']);
 state.requested = 2;
 for (const item of state.items) {item.status = 'ready'; item.accepted = true;}
 state.items.push({...newSlot(state.items[0].request,0),status:'ready',accepted:true});
 state.items.push({...newSlot(state.items[1].request,1),status:'ready',accepted:true});
 assert.ok([0,1].includes(nextReplacementFocus(state)));
});

test('coverage lists every topic and the ones with nothing accepted', () => {
 const state = batch(['a','b']);
 state.requested = 2;
 state.items[0] = {...state.items[0],status:'ready',accepted:true};
 state.items[1] = {...state.items[1],status:'held'};
 const report = coverage(state);
 assert.deepEqual(report.topics,[{topic:'a',attempts:1,accepted:1,noEvidence:0},{topic:'b',attempts:1,accepted:0,noEvidence:0}]);
 assert.deepEqual(report.uncoveredReasons,[{topic:'b',reason:'not reached'}]);
 assert.deepEqual(report.uncovered,['b']);
});

test('a topic stops taking retries after repeated misses or missing evidence', () => {
 const misses = Array.from({length:uncoveredMissLimit},() => [0,{status:'held'}]);
 const state = batch(['a','b','c'],[...misses,[1,{status:'failed',reason:'generation_rejected:NO_INDEXED_EVIDENCE'}],
  [1,{status:'failed',reason:'generation_rejected:NO_INDEXED_EVIDENCE'}]]);
 assert.deepEqual([...closedFocuses(state)].sort(),[0,1]);
 for (let index = 0; index < 4; index++) {
  const focus = nextReplacementFocus(state);
  assert.equal(focus,2);
  state.items.push(newSlot(state.items[focus].request,focus));
 }
 assert.equal(coverage(state).uncoveredReasons.find(row => row.topic === 'b').reason,'no textbook evidence');
 assert.equal(evidenceLimit,2);
});

test('provider outages do not count as misses', () => {
 const outages = Array.from({length:missLimit + 2},() => [0,{status:'held',reason:'review_provider_unavailable'}]);
 assert.equal(closedFocuses(batch(['a','b'],outages)).size,0);
});

test('when every topic is closed the batch still has somewhere to go', () => {
 const misses = [0,1].flatMap(focus => Array.from({length:missLimit},() => [focus,{status:'held'}]));
 assert.ok([0,1].includes(nextReplacementFocus(batch(['a','b'],misses))));
});

test('bold or highlighted topics (weight 2) may take twice the share', () => {
 const items = prepare({id:'6dc0b6a4-f536-44d3-aef8-a52e3ef9726d',count:25,confirm:true,goal:'accepted',
  jobs:[{...job('bold'),weight:2},job('plain')]});
 assert.equal(items[0].weight,2);
 assert.equal('weight' in items[0].request,false,'weight is a batch setting, not sent to the generator');
 const state = {initialJobCount:2,requested:25,items};
 assert.equal(focusCap(state,0),2 * focusCap(state,1));
 assert.equal(prepare({id:'6dc0b6a4-f536-44d3-aef8-a52e3ef9726d',count:25,confirm:true,jobs:[{...job('x'),weight:5}]}),null);
});

test('a topic that keeps producing keeps its retries', () => {
 const items = [...Array.from({length:missLimit},() => [0,{status:'held'}]), [0,{status:'ready',accepted:true}]];
 assert.equal(closedFocuses(batch(['a','b'],items)).has(0),false);
 const more = [...items, ...Array.from({length:missLimit},() => [0,{status:'held'}])];
 assert.equal(closedFocuses(batch(['a','b'],more)).has(0),true);
});
