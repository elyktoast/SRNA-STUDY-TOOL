// Screens queued questions written outside the tool (Claude in chat) one at a
// time through the staging gateway. Never publishes; stops on the first outage.
import assert from 'node:assert/strict';
import {stagingFetch as fetch} from './staging-http-request.mjs';
const project='https://xqyasyambwdyhsjkftqu.supabase.co';
const gateway='https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev';
const owner='c003287a-10ce-4cc9-926e-ef7c3a162a26';
const key=process.env.STAGING_SUPABASE_ANON_KEY;
const max=Number(process.env.SRNA_EXTERNAL_SCREEN_MAX||'25');
assert.ok(key,'Staging anon key required');
assert.ok(Number.isSafeInteger(max)&&max>=1&&max<=200,'Screen 1 to 200 submissions');
let token=process.env.SRNA_STAGING_REVIEWER_ACCESS_TOKEN;
const email=process.env.STAGING_TEST_ADMIN_EMAIL,password=process.env.STAGING_TEST_ADMIN_PASSWORD;
if(email&&password){
 const r=await fetch(project+'/auth/v1/token?grant_type=password',{method:'POST',redirect:'error',headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify({email,password})});
 assert.equal(r.status,200,'Staging sign-in failed');
 token=(await r.json()).access_token;
}
assert.ok(token,'Staging administrator session required');
const identity=await fetch(project+'/auth/v1/user',{headers:{apikey:key,Authorization:'Bearer '+token},redirect:'error'});
assert.equal(identity.status,200,'Staging identity unavailable');
assert.equal((await identity.json()).id,owner,'Screening must use the textbook owner account');
const headers={Origin:'https://staging.srnastudytool.com',Authorization:'Bearer '+token,'Content-Type':'application/json'};
const tally={accepted:0,held:0,failed:0};
for(let n=0;n<max;n++){
 const r=await fetch(gateway+'/generation/screen-external',{method:'POST',headers,redirect:'error',body:JSON.stringify({limit:1}),signal:AbortSignal.timeout(600000)});
 const data=await r.json().catch(()=>null);
 assert.ok(r.ok&&data&&data.published===false&&Array.isArray(data.screened),'Screening unavailable: HTTP '+r.status);
 if(!data.screened.length)break;
 for(const outcome of data.screened){
  console.log(JSON.stringify(outcome));
  if(outcome.status==='requeued'){console.log('Reviewer unavailable; remaining submissions stay queued.');process.exit(1);}
  tally[outcome.status]=(tally[outcome.status]||0)+1;
 }
}
// Drafts that passed everything but the cross-book check (busy providers)
// get that one check rerun, then a second acceptance attempt.
const recheck=await fetch(gateway+'/generation/screen-external',{method:'POST',headers,redirect:'error',body:JSON.stringify({limit:10,mode:'recheck_cross_book'}),signal:AbortSignal.timeout(600000)});
const rechecked=await recheck.json().catch(()=>null);
assert.ok(recheck.ok&&rechecked&&rechecked.published===false&&Array.isArray(rechecked.screened),'Cross-book re-check unavailable: HTTP '+recheck.status);
for(const outcome of rechecked.screened)console.log('recheck',JSON.stringify(outcome));
console.log('Summary',JSON.stringify(tally));
