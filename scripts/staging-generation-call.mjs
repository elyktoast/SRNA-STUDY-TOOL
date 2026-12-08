// One read-only call to a staging /generation/screen-external mode, printed as
// JSON lines (for calibration and reports). Never publishes.
import assert from 'node:assert/strict';
import {stagingFetch as fetch} from './staging-http-request.mjs';
const project='https://xqyasyambwdyhsjkftqu.supabase.co';
const gateway='https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev';
const mode=process.env.SRNA_CALL_MODE;
assert.ok(['repeat_calibration','repeat_sweep','fixed_test_set'].includes(mode),'Unknown mode');
const key=process.env.STAGING_SUPABASE_ANON_KEY;assert.ok(key,'Staging anon key required');
const s=await fetch(project+'/auth/v1/token?grant_type=password',{method:'POST',redirect:'error',headers:{apikey:key,'Content-Type':'application/json'},
 body:JSON.stringify({email:process.env.STAGING_TEST_ADMIN_EMAIL,password:process.env.STAGING_TEST_ADMIN_PASSWORD})});
assert.equal(s.status,200,'Staging sign-in failed');
const headers={Origin:'https://staging.srnastudytool.com',Authorization:'Bearer '+(await s.json()).access_token,'Content-Type':'application/json'};
const r=await fetch(gateway+'/generation/screen-external',{method:'POST',headers,redirect:'error',body:JSON.stringify({limit:1,mode}),signal:AbortSignal.timeout(600000)});
const data=await r.json().catch(()=>null);
assert.ok(r.ok&&data?.published===false,'Call failed: HTTP '+r.status+' '+JSON.stringify(data)?.slice(0,300));
for(const row of data.screened)console.log(JSON.stringify(row));
