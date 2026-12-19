// Goals step 8: start (or follow) a 25/50/100 accepted-question MC batch on
// staging, planned from an NCE/SEE domain by official weights, and report
// acceptance, attempts and topic coverage. Never publishes.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {stagingFetch as fetch} from './staging-http-request.mjs';
const project='https://xqyasyambwdyhsjkftqu.supabase.co';
const gateway='https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev';
const owner='c003287a-10ce-4cc9-926e-ef7c3a162a26';
const books={ehrenwerth:'8343459f-0595-4375-8ac6-7700e6792abe',miller:'01798603-49cf-4676-a32b-f71e99014e49',
 barash:'63b8c321-ba83-43a6-a544-1ccb04f46046',nagelhout:'6f1b2869-d6ad-4adf-a9d8-888e8a3d9b9d',
 flood:'62f162fd-6c12-4899-b45b-6466e688f570',hines:'a3a0b8f8-7a7f-4664-a22c-63f4bbbdf263',
 jaffe:'2c159ba4-f1b0-4d51-81e4-2a4ecdb85162',guide:'2a589498-aaa4-410f-b51a-00d3ab99eafd'};
const action=process.env.SRNA_BENCH_ACTION||'start';
const count=Number(process.env.SRNA_BENCH_COUNT||'25');
const mode=process.env.SRNA_BENCH_MODE||'NCE';
const domain=process.env.SRNA_BENCH_DOMAIN||undefined;
const jobsFile=process.env.SRNA_BENCH_JOBS_FILE||'';
const waitMinutes=Number(process.env.SRNA_BENCH_WAIT_MINUTES||'280');
assert.ok(['start','status','cancel'].includes(action),'Action is start, status or cancel');
assert.ok([20,25,50,100].includes(count),'Count is 20, 25, 50 or 100');
// Daily fill (Kyle, Dec 18): domains still under this many approved questions,
// picked at random weighted by how far each is behind.
const target=Number(process.env.SRNA_BENCH_TARGET||'0');
const key=process.env.STAGING_SUPABASE_ANON_KEY;assert.ok(key,'Staging anon key required');
// Staging sessions last about an hour; sign in again when the gateway says 403.
const signIn=async()=>{
 const r=await fetch(project+'/auth/v1/token?grant_type=password',{method:'POST',redirect:'error',headers:{apikey:key,'Content-Type':'application/json'},
  body:JSON.stringify({email:process.env.STAGING_TEST_ADMIN_EMAIL,password:process.env.STAGING_TEST_ADMIN_PASSWORD})});
 assert.equal(r.status,200,'Staging sign-in failed');
 headers.Authorization='Bearer '+(await r.json()).access_token;
};
const headers={Origin:'https://staging.srnastudytool.com','Content-Type':'application/json'};
await signIn();
// A staging deploy restarts the gateway for a few minutes (503 batch_unavailable);
// the batch itself is saved, so wait it out instead of failing the run.
const post=async(path,body,retried=false,outage=0)=>{let res;
 try{res=await fetch(gateway+path,{method:'POST',headers,redirect:'error',body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});}
 catch(error){if(outage<20){await new Promise(r=>setTimeout(r,30000));return post(path,body,retried,outage+1);}throw error;}
 if([502,503,504].includes(res.status)&&outage<20){console.log(path+' HTTP '+res.status+'; retrying in 30 s');await new Promise(r=>setTimeout(r,30000));return post(path,body,retried,outage+1);}
 if(res.status===403&&!retried){await signIn();return post(path,body,true,outage);}
 const data=await res.json().catch(()=>null);assert.ok(res.ok&&data,path+' failed: HTTP '+res.status+' '+JSON.stringify(data));return data;};
if(action==='start'){
 // A lecture jobs file holds derived topic names and NCE objectives only, never lecture text.
 const planned=jobsFile
  ? JSON.parse(readFileSync(jobsFile,'utf8')).jobs.slice(0,count).map(({topic,mode,domain,section,objective,format,importance})=>({body:{topic,mode,domain,section,objective,format},weight:['bold','highlighted'].includes(importance)?2:1}))
  : (await post('/generation/blueprint-plan',{mode,count,...(domain?{domain}:{}),...(target?{target_per_domain:target}:{})})).jobs;
 if(target&&!planned.length){console.log('Every domain has at least',target,'approved questions; nothing to start.');process.exit(0);}
 assert.ok(planned.length>0,'No jobs planned');
 // Every indexed book is in scope. The primary book must hold evidence for the
 // topic, so try books in order (equipment items lead with Ehrenwerth) with the
 // evidence-only preflight, which makes no model calls.
 const preflight=async body=>{const res=await fetch(gateway+'/generation/preflight',{method:'POST',headers,redirect:'error',body:JSON.stringify({...body,item_id:randomUUID()}),signal:AbortSignal.timeout(120000)});return res.ok;};
 const jobs=[];
 for(const {body,weight} of planned){
  const {item_id:ignored,...rest}=body;
  const order=[...new Set([body.domain==='II'?books.ehrenwerth:books.miller,books.miller,books.barash,books.nagelhout,...Object.values(books)])];
  let chosen=null;
  for(const primary of order){
   const job={...rest,textbook_id:primary,textbook_ids:[primary,...Object.values(books).filter(id=>id!==primary).sort()],limit:20};
   const weighted=weight===2?{...job,weight:2}:job;
   if(await preflight(job)){chosen=weighted;break;}
  }
  if(chosen)jobs.push(chosen);else console.log('No indexed evidence in any book for',rest.topic);
 }
 assert.ok(jobs.length>0,'No job has indexed evidence');
 const started=await post('/generation/mc-batch',{action:'start',id:randomUUID(),count,confirm:true,goal:'accepted',jobs});
 assert.ok(started.batch,'Batch did not start: '+JSON.stringify(started));
 console.log('started',started.batch.id,'jobs',jobs.length);
}
if(action==='cancel'){const current=(await post('/generation/mc-batch',{action:'status'})).batch;assert.ok(current?.id,'No batch to cancel');console.log('cancel',current.id,JSON.stringify((await post('/generation/mc-batch',{action:'cancel',id:current.id})).batch?.status));}
const deadline=Date.now()+waitMinutes*60000;
let snap;
for(;;){
 snap=(await post('/generation/mc-batch',{action:'status'})).batch;
 const items=snap?.items||[];
 const counts=items.reduce((a,i)=>(a[i.status]=(a[i.status]||0)+1,a),{});
 console.log(new Date().toISOString(),snap?.status,'accepted',snap?.acceptedCount,'of',snap?.requested,JSON.stringify(counts));
 if(!snap||['complete','cancelled'].includes(snap.status)||Date.now()>deadline)break;
 await new Promise(r=>setTimeout(r,120000));
}
console.log('Summary',JSON.stringify({id:snap?.id,status:snap?.status,reason:snap?.reason,accepted:snap?.acceptedCount,requested:snap?.requested,
 attempts:snap?.items?.filter(i=>!['queued','started'].includes(i.status)).length,uncovered:snap?.coverage?.uncovered}));
console.log('Coverage',JSON.stringify(snap?.coverage?.topics));
const reasons={};for(const i of snap?.items||[])if(i.status!=='ready'&&i.reason)reasons[i.status+': '+i.reason]=(reasons[i.status+': '+i.reason]||0)+1;
console.log('Reasons',JSON.stringify(Object.entries(reasons).sort((a,b)=>b[1]-a[1])));
// Goals done-when measures for this batch window, from the drafts it saved.
const starts=(snap?.items||[]).map(i=>i.startedAt).filter(Number.isFinite);
const since=process.env.SRNA_BENCH_SINCE||(starts.length?new Date(Math.min(...starts)-60000).toISOString():'');
if(since){
 const rep=await post('/generation/screen-external',{mode:'batch_report',since}).catch(e=>({error:String(e.message||e)}));
 console.log('Report',JSON.stringify(rep?.screened?.[0]??rep));
}
