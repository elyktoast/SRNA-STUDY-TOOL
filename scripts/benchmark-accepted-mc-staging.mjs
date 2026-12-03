import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {stagingFetch as fetch} from './staging-http-request.mjs';

const gateway = 'https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev';
const project = 'https://xqyasyambwdyhsjkftqu.supabase.co';
const origin = 'https://staging.srnastudytool.com';
const env = process.env;
assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
let token = env.SRNA_STAGING_REVIEWER_ACCESS_TOKEN;
async function json(url, options={}) {
 const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(90000),...options});
 const result = await response.json().catch(() => null);
 if (!response.ok) {
  const rule = typeof result?.rule === 'string' && /^[A-Z_]{2,64}$/.test(result.rule) ? ' ' + result.rule : '';
  throw Error('Staging HTTP ' + response.status + rule);
 }
 return result;
}
if (env.STAGING_TEST_ADMIN_EMAIL && env.STAGING_TEST_ADMIN_PASSWORD) {
 const auth = await json(project+'/auth/v1/token?grant_type=password',{method:'POST',headers:{
  apikey:env.STAGING_SUPABASE_ANON_KEY,'Content-Type':'application/json'
 },body:JSON.stringify({email:env.STAGING_TEST_ADMIN_EMAIL,password:env.STAGING_TEST_ADMIN_PASSWORD})});
 token = auth.access_token;
}
assert.ok(token);
const identity = await json(project+'/auth/v1/user',{headers:{
 apikey:env.STAGING_SUPABASE_ANON_KEY,Authorization:'Bearer '+token,
}});
assert.equal(identity.id,'c003287a-10ce-4cc9-926e-ef7c3a162a26');
const headers = {Origin:origin,Authorization:'Bearer '+token,'Content-Type':'application/json'};
const call = (path,body) => json(gateway+path,{headers,...(body?{method:'POST',body:JSON.stringify(body)}:{})});
const manage = body => call('/generation/mc-batch',body);
const lecture_text = [
 '# Peripheral nerve stimulator setup',
 '• Electrode placement and stimulation site selection',
 '• Supramaximal stimulation and baseline twitch response',
 '# Neuromuscular stimulation patterns',
 '• Single twitch, train-of-four, tetanus, double-burst stimulation, and posttetanic count',
 '• Interpreting fade and depth of neuromuscular blockade',
 '# Qualitative twitch assessment',
 '• Visual and tactile assessment and their limitations',
 '# Monitoring for residual neuromuscular blockade',
 '• Train-of-four count, train-of-four ratio, and assessment of recovery',
 '# Quantitative Monitoring: Mechanomyography',
 '• Distinguish force measurement from other observable signals',
 '# Quantitative Monitoring: Acceleromyography',
 '• Compare acceleration-based and force-based measurement',
 '# Quantitative Monitoring: Electromyography',
 '• Identify the signal measured after evoked nerve stimulation',
 '# Quantitative Monitoring: Kinemyography',
 '• Distinguish motion transduction from recording muscle electrical activity',
 '# Quantitative Monitoring: Phonomyography',
 '• Identify the measured signal during evoked muscle contraction',
 '# Quantitative Monitoring: Compressomyography',
 '• Compare the measurement principle with other quantitative methods',
].join('\n');
// Later stages need more distinct teaching points than one 10-point lecture
// holds, and every stage must avoid questions accepted by earlier stages.
// Each outline is planned with its own NCE classification.
const pharmacology = [
 '# Neuromuscular junction physiology',
 '• Acetylcholine release, nicotinic receptor activation, and end-plate depolarization',
 '• Extrajunctional receptor upregulation after denervation, burns, or immobilization',
 '# Succinylcholine',
 '• Mechanism of depolarizing blockade and fasciculations',
 '• Hyperkalemia risk and contraindications',
 '• Plasma cholinesterase deficiency and prolonged blockade',
 '• Phase II block after repeated or prolonged administration',
 '# Nondepolarizing neuromuscular blocking agents',
 '• Competitive antagonism at the nicotinic receptor',
 '• Aminosteroid versus benzylisoquinolinium structure and side effects',
 '• Cisatracurium Hofmann elimination in renal and hepatic failure',
 '• Vecuronium and pancuronium elimination and active metabolites',
 '• Histamine release with benzylisoquinolinium compounds',
 '# Factors that alter neuromuscular blockade',
 '• Volatile anesthetic, aminoglycoside, and magnesium potentiation',
 '• Hypothermia, acidosis, and electrolyte disturbances',
 '• Myasthenia gravis and Lambert-Eaton syndrome sensitivity',
 '# Reversal of neuromuscular blockade',
 '• Neostigmine mechanism and its ceiling effect',
 '• Anticholinergic pairing with glycopyrrolate or atropine',
 '• Sugammadex encapsulation of rocuronium and vecuronium',
 '• Sugammadex interaction with hormonal contraceptives',
 '• Matching reversal choice to depth of blockade',
].join('\n');
const inhalation = [
 '# Inhalation anesthetic uptake and distribution',
 '• Blood-gas partition coefficient and speed of induction',
 '• Alveolar ventilation, cardiac output, and the rise of alveolar concentration',
 '• Second gas and concentration effects',
 '# Minimum alveolar concentration',
 '• Factors that increase or decrease MAC',
 '# Organ system effects of volatile anesthetics',
 '• Cardiovascular effects of sevoflurane, desflurane, and isoflurane',
 '• Respiratory depression and bronchodilation',
 '• Cerebral blood flow and intracranial pressure',
 '# Nitrous oxide',
 '• Expansion of closed gas spaces',
 '• Diffusion hypoxia',
 '# Volatile agent degradation and toxicity',
 '• Compound A and carbon monoxide production with carbon dioxide absorbents',
].join('\n');
const localAnesthetics = [
 '# Local anesthetic mechanism',
 '• Sodium channel blockade and differential nerve fiber sensitivity',
 '• pKa, lipid solubility, and protein binding effects on onset, potency, and duration',
 '# Ester and amide local anesthetics',
 '• Metabolism and allergy differences',
 '# Local anesthetic systemic toxicity',
 '• Central nervous system and cardiovascular toxicity progression',
 '• Lipid emulsion treatment',
 '# Local anesthetic adjuncts',
 '• Epinephrine effects on duration and systemic absorption',
 '• Sodium bicarbonate effect on onset',
].join('\n');
const airway = [
 '# Airway assessment',
 '• Mallampati classification and predictors of difficult laryngoscopy',
 '• Thyromental distance, mouth opening, and neck mobility',
 '# Airway devices',
 '• Supraglottic airway placement and contraindications',
 '• Video laryngoscopy versus direct laryngoscopy',
 '# Difficult airway management',
 '• Difficult airway algorithm and the cannot intubate, cannot oxygenate situation',
 '• Awake fiberoptic intubation preparation and topical anesthesia',
 '# Aspiration risk',
 '• Rapid sequence induction and cricoid pressure',
 '• Preoxygenation and apneic oxygenation',
].join('\n');
const intravenous = [
 '# Intravenous induction agents',
 '• Propofol mechanism, hemodynamic effects, and injection pain',
 '• Etomidate hemodynamic stability and adrenal suppression',
 '• Ketamine NMDA antagonism, sympathetic stimulation, and emergence phenomena',
 '• Methohexital and seizure threshold',
 '# Benzodiazepines',
 '• Midazolam GABA-A modulation and flumazenil reversal',
 '# Dexmedetomidine',
 '• Alpha-2 agonism, sedation without respiratory depression, and bradycardia',
].join('\n');
const neuraxial = [
 '# Spinal anesthesia',
 '• Baricity, patient position, and block spread',
 '• Hypotension and bradycardia from sympathectomy',
 '• Post-dural puncture headache and epidural blood patch',
 '# Epidural anesthesia',
 '• Test dose and detection of intravascular or intrathecal placement',
 '• Differences in onset and block density compared with spinal anesthesia',
 '# Neuraxial complications',
 '• Epidural hematoma risk with anticoagulation',
 '• High or total spinal block recognition',
].join('\n');
const outlines = [
 // Stage 25 uses the same five outlines as stage 50: on three narrow
 // outlines the last attempts of a 25-question run were mostly duplicates.
 [{lecture_text,domain:'II',section:'C',objective:'II.C.4'},{lecture_text:pharmacology,domain:'I',section:'C',objective:'I.C.4'},
  {lecture_text:inhalation,domain:'I',section:'C',objective:'I.C.2'},{lecture_text:localAnesthetics,domain:'I',section:'C',objective:'I.C.5'},
  {lecture_text:airway,domain:'III',section:'H',objective:'III.H.4'}],
 [{lecture_text,domain:'II',section:'C',objective:'II.C.4'},{lecture_text:pharmacology,domain:'I',section:'C',objective:'I.C.4'},
  {lecture_text:inhalation,domain:'I',section:'C',objective:'I.C.2'},{lecture_text:localAnesthetics,domain:'I',section:'C',objective:'I.C.5'},
  {lecture_text:airway,domain:'III',section:'H',objective:'III.H.4'}],
 [{lecture_text,domain:'II',section:'C',objective:'II.C.4'},{lecture_text:pharmacology,domain:'I',section:'C',objective:'I.C.4'},
  {lecture_text:inhalation,domain:'I',section:'C',objective:'I.C.2'},{lecture_text:localAnesthetics,domain:'I',section:'C',objective:'I.C.5'},
  {lecture_text:airway,domain:'III',section:'H',objective:'III.H.4'},{lecture_text:intravenous,domain:'I',section:'C',objective:'I.C.3'},
  {lecture_text:neuraxial,domain:'III',section:'I',objective:'III.I.4'}],
];
const campaign = ["69c84ca5-7252-49f2-8152-f687ce1362f5", "87064c5d-2419-42a0-bffd-32b90ea4b82f", "0558e6b9-cc33-4640-b90b-e80d46957e60"].map((id,index)=>({id,count:[25,50,100][index]}));
const initial = process.env.START_MCBENCH === 'true';
if (process.env.CANCEL_MCBENCH === 'true') {
 const {batch:active}=await manage({action:'status'});
 if (!campaign.some(entry=>entry.id===active?.id)) {
  console.log(JSON.stringify({event:'cancel_skipped',reason:'outside_campaign'}));
  process.exit(0);
 }
 const {batch:cancelled}=await manage({action:'cancel',id:active.id});
 const done=cancelled.items.filter(item=>!['started','queued'].includes(item.status));
 console.log(JSON.stringify({event:'cancel_requested',id:cancelled.id,status:cancelled.status,
  accepted:cancelled.acceptedCount,attempts:done.length,in_flight:cancelled.items.filter(i=>i.status==='started').length,
  observed_at:new Date().toISOString()}));
 process.exit(0);
}
const {batch:previous}=await manage({action:'status'});
const stage=campaign.findIndex(entry=>entry.id===previous?.id);
let next;
if(stage===-1){
 if(!initial || (previous && !['complete','cancelled'].includes(previous.status))){
  console.log(JSON.stringify({event:'blocked',reason:'outside_campaign',active:Boolean(previous&&!['complete','cancelled'].includes(previous.status))}));
  process.exit(0);
 }
 next=campaign[0];
}else{
 const completed=previous.items.filter(item=>!['started','queued'].includes(item.status));
 const terminal=['complete','cancelled'].includes(previous.status);
 console.log(JSON.stringify({event:terminal?'terminal':'progress',id:previous.id,target:previous.requested,
   status:previous.status,reason:previous.reason,accepted:previous.acceptedCount,attempts:completed.length,
   deadline_at:previous.deadlineAt,observed_at:new Date().toISOString(),
   ...(terminal?{item_ids:completed.map(item=>item.id)}:{})}));
 if(!terminal || previous.status!=='complete' || previous.reason!=='target_reached' ||
    previous.acceptedCount!==previous.requested || stage===2)process.exit(0);
 next=campaign[stage+1];
}
const stageIndex=campaign.indexOf(next);
const plans=[];
for(const outline of outlines[stageIndex]){
 const plan=await call('/generation/lecture-plan',{
  lecture_text:outline.lecture_text,textbook_id:'all',count:next.count,mode:'NCE',format:'MC',
  domain:outline.domain,section:outline.section,objective:outline.objective,
 });
 assert.equal(plan.paid_calls_requested,false);
 plans.push(plan.jobs.map(job=>job.body));
}
// Interleave outlines so early attempts cover every lecture.
const jobs=[];
for(let index=0;jobs.length<next.count&&plans.some(list=>index<list.length);index++){
 for(const list of plans)if(index<list.length&&jobs.length<next.count)jobs.push(list[index]);
}
console.log(JSON.stringify({event:'planned',stage:next.count,per_outline:plans.map(list=>list.length),jobs:jobs.length}));
assert.ok(new Set(jobs.map(job=>job.topic)).size>=4,'Too few grounded lecture topics for safe benchmark');
const preflight=await call('/generation/preflight',jobs[0]);
assert.equal(preflight.authoring_contract,'2026-12-02-v54');
assert.ok(preflight.passage_count>0);
const startedAt=new Date().toISOString();
const {batch}=await manage({action:'start',id:next.id,count:next.count,jobs,goal:'accepted',confirm:true});
assert.equal(batch.id,next.id);
assert.equal(batch.goal,'accepted');
assert.equal(batch.attemptLimit,next.count*3);
console.log(JSON.stringify({event:'started',id:batch.id,target:batch.requested,planned:jobs.length,
 attempt_limit:batch.attemptLimit,started_at:startedAt,deadline_at:batch.deadlineAt}));
