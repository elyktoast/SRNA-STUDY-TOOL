import {startReviewer} from './container-start.js';

const path = '/generation/mc-batch';
const origin = 'https://staging.srnastudytool.com';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fields = new Set('topic mode domain section objective format textbook_id textbook_ids section_id include_subsections page_start page_end limit item_id weight'.split(' '));
export const isBatchPath = value => value === path;

async function internal(env, owner, action, payload) {
 const container = await startReviewer(env);
 const body = JSON.stringify(payload);
 const timestamp = String(Math.floor(Date.now() / 1000));
 const encoder = new TextEncoder();
 const key = await crypto.subtle.importKey('raw', encoder.encode(env.STAGING_RECEIPT_SIGNING_SECRET), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
 const input = encoder.encode(['srna-mc-batch-v1', action, owner, timestamp, body].join('\n'));
 const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, input)), byte => byte.toString(16).padStart(2,'0')).join('');
 return container.fetch(new Request('http://reviewer.internal/internal/mc-batch/' + action, {
  method:'POST', body, headers:{Origin:origin,'Content-Type':'application/json',
   'X-Batch-Owner':owner,'X-Batch-Time':timestamp,'X-Batch-Signature':signature},
 }));
}

export async function batchRoute(request, env, owner) {
 const headers = {'Access-Control-Allow-Origin':origin,Vary:'Origin','Cache-Control':'private, no-store'};
 const reply = (status, data) => Response.json(data,{status,headers});
 if (env.AI_MC_BATCH_ENABLED !== 'true' || env.AI_GENERATION_CHECKPOINTS_ENABLED !== 'true' || !env.MC_BATCH) return reply(503,{error:'batch_unavailable'});
 if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{...headers,
  'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Authorization, Content-Type'}});
 if (request.method !== 'POST' || new URL(request.url).search || !uuid.test(owner)) return reply(400,{error:'invalid_batch_request'});
 try {
  const reader = request.body?.getReader();
  if (!reader) return reply(400,{error:'invalid_batch_request'});
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let body = '', size = 0;
  for (;;) {
   const {value,done} = await reader.read();
   if (done) break;
   size += value.byteLength;
   if (size > 128 * 1024) {
    await reader.cancel();
    return reply(413,{error:'batch_request_too_large'});
   }
   body += decoder.decode(value,{stream:true});
  }
  let data;
  try { data = JSON.parse(body + decoder.decode()); } catch { return reply(400,{error:'invalid_batch_request'}); }
  if (!['start','status','resume','cancel'].includes(data?.action)) return reply(400,{error:'invalid_batch_request'});
  if (!(await internal(env,owner,'access',{})).ok) return reply(403,{error:'batch_access_denied'});
  const queue = env.MC_BATCH.getByName(owner);
  const result = await queue.control(owner,data);
  return reply(result.error ? 409 : 200,result);
 } catch {
  return reply(503,{error:'batch_unavailable'});
 }
}

export function acceptedCount(batch) {
 return new Set(batch.items.filter(item => item.status === 'ready' && item.accepted === true && uuid.test(item.draftId))
  .map(item => item.draftId)).size;
}

export function newSlot(request, focus, weight) {
 return {id:crypto.randomUUID(),request,status:'queued',...(Number.isInteger(focus) ? {focus} : {}),
  ...(weight > 1 ? {weight} : {})};
}

// Goals step 4: a topic stops taking replacement attempts once it has missed
// missLimit times per question it got accepted plus one (a topic that keeps
// producing stays open, a dead one closes after 4), or after evidenceLimit
// attempts that found no textbook evidence. The budget is about 4 attempts per
// accepted question.
export const missLimit = 4, evidenceLimit = 2;
// A topic with nothing accepted yet gets a few more tries before it closes: at a
// 15% acceptance rate, 4 tries leave over half of real topics uncovered.
export const uncoveredMissLimit = 6;
const providerTrouble = item => item.reason === 'review_provider_unavailable' ||
 /^generation_provider_unavailable/.test(item.reason || '');
export function closedFocuses(batch) {
 const count = batch.initialJobCount, misses = Array(count).fill(0), noEvidence = Array(count).fill(0),
  accepted = Array(count).fill(0);
 batch.items.forEach((item,index) => {
  const focus = Number.isInteger(item.focus) ? item.focus : index;
  if (focus < 0 || focus >= count || providerTrouble(item)) return;
  if (item.accepted === true) accepted[focus]++;
  else if (item.status === 'held' || item.status === 'failed') misses[focus]++;
  if (/NO_INDEXED_EVIDENCE/.test(item.reason || '')) noEvidence[focus]++;
 });
 return new Set(Array.from({length:count},(_,focus) => focus)
  .filter(focus => misses[focus] >= (accepted[focus] ? missLimit * (accepted[focus] + 1) : uncoveredMissLimit)
   || noEvidence[focus] >= evidenceLimit));
}

// A focus whose drafts were flagged as duplicates twice has likely run out of
// distinct questions. Prefer focuses whose objective is producing accepted
// questions, then fewer attempts and duplicate flags, in the original
// round-robin order when they tie. If every focus is saturated, keep using
// all of them rather than stopping early.
export const saturatedDuplicates = 2;
export function nextReplacementFocus(batch) {
 const count = batch.initialJobCount;
 const attempts = Array(count).fill(0), duplicates = Array(count).fill(0);
 batch.items.forEach((item,index) => {
  const focus = Number.isInteger(item.focus) ? item.focus : index;
  if (focus < 0 || focus >= count) return;
  attempts[focus]++;
  if (item.duplicate === true) duplicates[focus]++;
 });
 // Acceptance by blueprint objective (or topic) among finished attempts in
 // this batch. Replacement attempts go first to the objectives that are
 // producing accepted questions; a held draft, duplicates included, lowers
 // its objective's share. The +1/+2 prior keeps untried objectives in play.
 const area = focus => {
  const request = batch.items[focus]?.request || {};
  return typeof request.objective === 'string' ? request.objective : request.topic;
 };
 const tally = new Map();
 batch.items.forEach((item,index) => {
  // A draft held only because a reviewer was unavailable says nothing about
  // the objective.
  if ((item.status !== 'ready' && item.status !== 'held') || item.reason === 'review_provider_unavailable') return;
  const focus = Number.isInteger(item.focus) ? item.focus : index;
  if (focus < 0 || focus >= count) return;
  const entry = tally.get(area(focus)) || {accepted:0,finished:0};
  entry.finished++;
  if (item.accepted === true) entry.accepted++;
  tally.set(area(focus),entry);
 });
 const share = focus => {
  const entry = tally.get(area(focus)) || {accepted:0,finished:0};
  return (entry.accepted + 1) / (entry.finished + 2);
 };
 // Spread accepted questions across the source. One lecture bullet supports
 // only a few distinct questions, so a focus stops taking replacements once it
 // holds its share of accepted questions (focusCap). Among open focuses, a
 // productive objective still wins.
 const accepted = Array(count).fill(0);
 batch.items.forEach((item,index) => {
  const focus = Number.isInteger(item.focus) ? item.focus : index;
  if (focus >= 0 && focus < count && item.accepted === true) accepted[focus]++;
 });
 const closed = closedFocuses(batch);
 const start = (batch.items.length - count) % count;
 const order = Array.from({length:count},(_,offset) => (start + offset) % count);
 const open = order.filter(focus => !closed.has(focus));
 const fresh = (open.length ? open : order).filter(focus => duplicates[focus] < saturatedDuplicates);
 const underCap = list => list.filter(focus => accepted[focus] < focusCap(batch,focus));
 const pool = open.length ? open : order;
 const capped = underCap(fresh).length ? underCap(fresh) : underCap(pool).length ? underCap(pool) : fresh.length ? fresh : pool;
 // Coverage first (goals: every slide gets a question): while any open topic has
 // nothing accepted, replacements go to those topics, fewest attempts first.
 const uncovered = capped.filter(focus => accepted[focus] === 0);
 if (uncovered.length) return uncovered.reduce((best,focus) =>
  attempts[focus] + duplicates[focus] < attempts[best] + duplicates[best] ? focus : best);
 const choices = capped;
 return choices.reduce((best,focus) => {
  const difference = share(focus) - share(best);
  if (Math.abs(difference) > 1e-9) return difference > 0 ? focus : best;
  return attempts[focus] + duplicates[focus] < attempts[best] + duplicates[best] ? focus : best;
 });
}

// About 1.5 times an even share of the batch, and never under 2. A 100-question
// batch over 60 lecture bullets allows 3 accepted questions per bullet.
// Bold or highlighted lecture material (weight 2) may take twice the share.
export function focusCap(batch, focus) {
 const focuses = Math.max(1, batch.initialJobCount || 1);
 const requested = Number.isInteger(batch.requested) && batch.requested > 0 ? batch.requested : focuses;
 const weight = Number.isInteger(focus) && batch.items?.[focus]?.weight === 2 ? 2 : 1;
 return weight * Math.max(2, Math.ceil(1.5 * requested / focuses));
}

export function snapshot(batch) {
 if (!batch) return {batch:null};
 return {batch:{id:batch.id, requested:batch.requested, status:batch.status, reason:batch.reason, nextRunAt:batch.nextRunAt,
  ...(batch.goal === 'accepted' ? {goal:batch.goal,attemptLimit:batch.attemptLimit,
   deadlineAt:batch.deadlineAt,acceptedCount:acceptedCount(batch)} : {}),
  items:batch.items.map(({id,request,status,draftId,reason,accepted}) => ({id,topic:request.topic,status,draftId,reason,accepted})),
  coverage:coverage(batch)}};
}

// Per-topic counts for the batch: every planned topic, how many attempts and
// accepted questions it got, and which topics ended with none accepted.
export function coverage(batch) {
 const rows = new Map();
 for (const item of batch.items) {
  const topic = item.request?.topic;
  if (typeof topic !== 'string') continue;
  const row = rows.get(topic) || {topic,attempts:0,accepted:0,noEvidence:0};
  if (/NO_INDEXED_EVIDENCE/.test(item.reason || '')) row.noEvidence++;
  if (!['queued','started'].includes(item.status)) row.attempts++;
  if (item.accepted === true) row.accepted++;
  rows.set(topic,row);
 }
 const topics = [...rows.values()];
 // Name why an uncovered topic got nothing, as the goals coverage report asks.
 const why = row => row.noEvidence >= evidenceLimit ? 'no textbook evidence' : row.attempts >= missLimit ? 'every attempt held or failed' : 'not reached';
 return {topics,uncovered:topics.filter(row => row.accepted === 0).map(row => row.topic),
  uncoveredReasons:topics.filter(row => row.accepted === 0).map(row => ({topic:row.topic,reason:why(row)})),focusCap:focusCap(batch)};
}

export function prepare(data) {
 if (!uuid.test(data.id) || ![20,25,50,100].includes(data.count) || data.confirm !== true ||
     (data.goal !== undefined && data.goal !== 'accepted') ||
     !Array.isArray(data.jobs) || !data.jobs.length || data.jobs.length > data.count) return null;
 if (data.jobs.some(job => !job || Object.keys(job).some(key => !fields.has(key)) ||
     job.format !== 'MC' || typeof job.topic !== 'string' || !job.topic.trim() ||
     typeof job.textbook_id !== 'string' || JSON.stringify(job).length > 1200 ||
     (job.weight !== undefined && job.weight !== 1 && job.weight !== 2))) return null;
 return data.jobs.map(({item_id:ignored,weight,...request}) => newSlot(request,undefined,weight));
}

export async function executeSlot(env, batch, slot, recover) {
 const prior = [...new Set(batch.items.filter(item => item.draftId).map(item => item.draftId))];
 const response = await internal(env,batch.owner,'run',{
  request:{...slot.request,item_id:slot.id,resume_completed_only:recover},prior,
 });
 if (!response.ok) {
  const body = await response.json().catch(() => null);
  if (response.status === 409 && body?.rule === 'GENERATION_BUSY' && !recover) return {status:'busy'};
  if (recover && response.status === 409 && body?.rule === 'CHECKPOINT_NOT_COMPLETE') {
   const startedAt = body.attempt_started_at_ms;
   const attemptedAt = Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= Date.now()
    ? startedAt : undefined;
   return {status:'checkpoint_missing',attemptedAt};
  }
  if (!recover && [429,503].includes(response.status) && /^PROVIDER_[A-Z_]+$/.test(body?.rule || '')) {
   const retryAfter = Number.isInteger(body.retry_after_seconds) && body.retry_after_seconds > 0 &&
    body.retry_after_seconds <= 3600 ? body.retry_after_seconds : undefined;
   return {status:'provider_failed',retryAfter};
  }
  // The reviewer refused the slot envelope itself. Every later slot would be
  // refused the same way, so stop instead of spending the attempt budget.
  if (!recover && response.status === 400 && body?.error === 'invalid_batch_slot') return {status:'failed',reason:'batch_request_invalid'};
  if (response.status >= 500 || response.status === 429 || response.status === 409 || recover) return {status:'interrupted'};
  if (response.status === 403) return {status:'failed',reason:'batch_access_denied'};
 // Keep the reviewer's fixed rule code so a batch report says which check rejected the slot.
 const rule = /^[A-Z][A-Z0-9_]{1,40}$/.test(body?.rule || '') ? body.rule : 'UNKNOWN';
 return {status:'failed',reason:`generation_rejected:${rule}`};
 }
 const result = await response.json();
 if (!uuid.test(result.draft_id) || result.published !== false || typeof result.requires_human_review !== 'boolean') throw Error('invalid_generation_result');
 const names = ['schema','deterministic_text','math','evidence','duplicates','blind_model','editorial_quality','explanation_evidence','independent_option_evidence','options_only'];
 const stages = names.map(name => result.screening?.stages?.[name]);
 const passed = stages.every(stage => stage?.status === 'pass' && stage.issues?.length === 0);
 const ready = result.draft_status === 'approved_for_bank' && result.requires_human_review === false && passed;
 const duplicate = result.screening?.stages?.duplicates?.status === 'flag';
 if (result.requires_human_review === false && !ready) throw Error('invalid_automatic_acceptance');
 const reviewReports = [...stages, result.screening?.independent_option_adjudication];
 const unavailable = reviewReports.some(report => /^(PROVIDER_|RELAY_)/.test(report?.provider_rule || report?.review_error || ''));
 return {status:ready?'ready':'held',draftId:result.draft_id,accepted:ready,...(duplicate?{duplicate:true}:{}),
  ...(unavailable?{reason:'review_provider_unavailable'}:{})};
}
