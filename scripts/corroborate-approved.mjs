import assert from 'node:assert/strict';
import {stagingFetch as fetch} from './staging-http-request.mjs';
const project='https://xqyasyambwdyhsjkftqu.supabase.co';
const gateway='https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev';
const owner='c003287a-10ce-4cc9-926e-ef7c3a162a26';
const key=process.env.STAGING_SUPABASE_ANON_KEY;
assert.ok(key,'Staging anon key required');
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
// Cross-book check for bank questions approved before that check existed: other
// books that agree become "also supported by" sources; a confirmed conflict takes
// the question out of the bank. Never publishes.
const tally={};let quiet=0;
for(let round=0;round<60;round++){
 const call=()=>fetch(gateway+'/generation/screen-external',{method:'POST',headers,redirect:'error',body:JSON.stringify({limit:5,mode:'corroborate_approved'}),signal:AbortSignal.timeout(600000)});
 let r=await call();
 // Staging sessions last about an hour; sign in again once when the gateway says 403.
 if(r.status===403&&email&&password){
  const s=await fetch(project+'/auth/v1/token?grant_type=password',{method:'POST',redirect:'error',headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify({email,password})});
  assert.equal(s.status,200,'Staging sign-in failed');headers.Authorization='Bearer '+(await s.json()).access_token;r=await call();
 }
 const data=await r.json().catch(()=>null);
 assert.ok(r.ok&&data&&data.published===false&&Array.isArray(data.screened),'Cross-book check unavailable: HTTP '+r.status);
 if(!data.screened.length)break;
 for(const outcome of data.screened){console.log(JSON.stringify(outcome));tally[outcome.status]=(tally[outcome.status]||0)+1;}
 // Busy providers: stop after three rounds where nothing could be checked.
 quiet=data.screened.every(o=>o.status==='still_pending')?quiet+1:0;
 if(quiet>=3){console.log('Reviewer busy; the rest stay unchecked for the next run.');break;}
}
console.log('Summary',JSON.stringify(tally));
