import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const source=readFileSync(new URL('../workers/source-library-staging/src/index.js',import.meta.url),'utf8');
const worker=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
const origin='https://staging.srnastudytool.com';
const uid='123e4567-e89b-42d3-a456-426614174000';
const objects=new Map();
const env={STAGING_ONLY:'true',ALLOWED_ORIGIN:origin,SUPABASE_URL:'https://staging-auth.example',SUPABASE_ANON_KEY:'test-public-key',ADMIN_USER_IDS:uid,TEXTBOOKS:{
 async list({prefix}){return {objects:[...objects].filter(([key])=>key.startsWith(prefix)).map(([key,v])=>({key,size:v.length,uploaded:new Date(),customMetadata:{name:'test.pdf'}})),truncated:false}},
 async put(key,body){objects.set(key,typeof body==='string'?new TextEncoder().encode(body):new Uint8Array(body))},
 async get(key){const v=objects.get(key);return v?{body:v,text:async()=>new TextDecoder().decode(v)}:null},
 async head(key){return objects.has(key)?{key}:null},
 async delete(key){objects.delete(key)}
}};
const previousFetch=globalThis.fetch;
const authCalls=[];
globalThis.fetch=async (url,options)=>{authCalls.push(String(url));return new Response(options?.headers?.authorization==='Bearer valid'?JSON.stringify({id:uid}):options?.headers?.authorization==='Bearer anonymous'?JSON.stringify({id:uid,is_anonymous:true}):'{}',{status:['Bearer valid','Bearer anonymous'].includes(options?.headers?.authorization)?200:401,headers:{'content-type':'application/json'}})};
function request(path,method='GET',headers={},body){return worker.fetch(new Request('https://staging-worker.example'+path,{method,headers:{origin,authorization:'Bearer valid',...headers},body}),env)}
test('rejects foreign origins',async()=>{const r=await worker.fetch(new Request('https://staging-worker.example/materials',{headers:{origin:'https://srnastudytool.com'}}),env);assert.equal(r.status,403)});
test('requires authentication',async()=>{const r=await request('/materials','GET',{authorization:'Bearer invalid'});assert.equal(r.status,403)});
test('rejects a non-allowlisted token through configured Supabase identity endpoint',async()=>{
 const before=authCalls.length;
 const r=await request('/materials','GET',{authorization:'Bearer unrelated-token'});
 assert.equal(r.status,403);
 assert.deepEqual(authCalls.slice(before),['https://staging-auth.example/auth/v1/user']);
});
test('rejects anonymous identity even if allowlisted',async()=>{const r=await request('/materials','GET',{authorization:'Bearer anonymous'});assert.equal(r.status,403)});
test('requires admin allowlist',async()=>{const r=await worker.fetch(new Request('https://staging-worker.example/materials',{headers:{origin,authorization:'Bearer valid'}}),{...env,ADMIN_USER_IDS:'00000000-0000-4000-8000-000000000000'});assert.equal(r.status,403)});
test('accepts additional staging admin without removing original admin',async()=>{
 const second='c003287a-10ce-4cc9-926e-ef7c3a162a26';
 const old=globalThis.fetch;
 globalThis.fetch=async()=>new Response(JSON.stringify({id:second}),{status:200,headers:{'content-type':'application/json'}});
 try {
  const r=await worker.fetch(new Request('https://staging-worker.example/materials',{headers:{origin,authorization:'Bearer valid'}}),{...env,ADDITIONAL_ADMIN_USER_IDS:second});
  assert.equal(r.status,200);
 } finally {globalThis.fetch=old;}
});
test('rejects non-PDF upload',async()=>{const r=await request('/materials','POST',{'content-type':'application/pdf'},'not a pdf');assert.equal(r.status,415)});
test('rejects oversized upload',async()=>{const r=await request('/materials','POST',{'content-type':'application/pdf'},'%PDF-'+'.'.repeat(20*1024*1024));assert.equal(r.status,413)});
test('uploads, lists, downloads and deletes user-owned PDF',async()=>{
 const upload=await request('/materials','POST',{'content-type':'application/pdf','x-file-name':'test.pdf'},'%PDF-1.4\nhello');
 assert.equal(upload.status,201);const result=await upload.json();assert.ok(result.path.startsWith(uid+'/'));
 const list=await request('/materials');assert.equal((await list.json()).items.length,1);
 const file=await request('/materials/item?path='+encodeURIComponent(result.path));assert.equal(file.status,200);assert.match(await file.text(),/^%PDF-/);
 const other=await request('/materials/item?path=00000000-0000-4000-8000-000000000000%2Ffoo.pdf');assert.equal(other.status,400);
 const deleted=await request('/materials/item?path='+encodeURIComponent(result.path),'DELETE');assert.equal(deleted.status,200);
 const missing=await request('/materials/item?path='+encodeURIComponent(result.path));assert.equal(missing.status,404);
});
test('fails closed when staging configuration is missing',async()=>{const r=await worker.fetch(new Request('https://staging-worker.example/materials',{headers:{origin}}),{...env,TEXTBOOKS:undefined});assert.equal(r.status,503)});
test.after(()=>{globalThis.fetch=previousFetch});

test('saves, loads and deletes an unapproved owner-scoped review draft',async()=>{
 const pdf=uid+'/chapter-review-test.pdf';
 objects.set(pdf,new TextEncoder().encode('%PDF-1.4'));
 const path='/chapter-reviews/draft?path='+encodeURIComponent(pdf);
 const payload={schema_version:2,review_fingerprint:'a'.repeat(64),decisions:[{group:1,decision:'Chapter',notes:'reviewed'}]};
 const saved=await request(path,'PUT',{'content-type':'application/json'},JSON.stringify(payload));
 assert.equal(saved.status,200);
 assert.equal((await saved.json()).approved,false);
 const loaded=await request(path);
 assert.equal(loaded.status,200);
 assert.deepEqual(await loaded.json(),payload);
 const listed=await request('/materials');
 assert.ok(!(await listed.json()).items.some(x=>x.path.includes('_review_drafts')));
 const removed=await request(path,'DELETE');
 assert.equal(removed.status,200);
 assert.equal((await request(path)).status,404);
 objects.delete(pdf);
});
test('rejects foreign owner and invalid review drafts',async()=>{
 const pdf=uid+'/invalid-review-test.pdf';objects.set(pdf,new TextEncoder().encode('%PDF-1.4'));
 const foreign=await request('/chapter-reviews/draft?path=00000000-0000-4000-8000-000000000000%2Ffile.pdf','PUT',{},'{}');
 assert.equal(foreign.status,400);
 const invalid=await request('/chapter-reviews/draft?path='+encodeURIComponent(pdf),'PUT',{'content-type':'application/json'},JSON.stringify({schema_version:2,review_fingerprint:'a'.repeat(64),decisions:[{group:2,decision:'Chapter',notes:''}]}));
 assert.equal(invalid.status,400);
 objects.delete(pdf);
});

test('rejects oversized streamed review draft without saving',async()=>{
 const pdf=uid+'/oversized-review-test.pdf';objects.set(pdf,new TextEncoder().encode('%PDF-1.4'));
 const path='/chapter-reviews/draft?path='+encodeURIComponent(pdf);
 const before=objects.size;
 const response=await request(path,'PUT',{'content-type':'application/json'},' '.repeat(256*1024+1));
 assert.equal(response.status,413);
 assert.equal(objects.size,before);
 objects.delete(pdf);
});
test('rejects invalid UTF-8 review draft with a client error',async()=>{
 const pdf=uid+'/invalid-encoding-test.pdf';objects.set(pdf,new TextEncoder().encode('%PDF-1.4'));
 const response=await request('/chapter-reviews/draft?path='+encodeURIComponent(pdf),'PUT',{'content-type':'application/json'},new Uint8Array([0xff,0xfe]));
 assert.equal(response.status,400);
 objects.delete(pdf);
});


test('review PDF preview is read-only, owner-scoped and cannot approve',async()=>{
 const pdf=uid+'/review-preview.pdf';
 objects.set(pdf,new TextEncoder().encode('%PDF-1.4\\npreview'));
 const path='/materials/review-pdf?path='+encodeURIComponent(pdf);
 const response=await request(path);
 assert.equal(response.status,200);
 assert.equal(response.headers.get('content-type'),'application/pdf');
 assert.equal(response.headers.get('x-review-approval-enabled'),'false');
 assert.match(response.headers.get('cache-control'),/no-store/);
 assert.match(await response.text(),/^%PDF-1.4/);
 assert.equal((await request('/materials/review-pdf?path='+encodeURIComponent('00000000-0000-4000-8000-000000000000/foreign.pdf'))).status,400);
 assert.equal((await request('/materials/review-pdf?path='+encodeURIComponent(uid+'/missing.pdf'))).status,404);
 assert.equal((await request(path,'POST')).status,404);
 assert.equal((await request(path,'GET',{authorization:'Bearer invalid'})).status,403);
 objects.delete(pdf);
});


test('review queue endpoint fails closed without verified PDF digest and denies cross-owner access',async()=>{
 const pdf=uid+'/review-queue-test.pdf';
 objects.set(pdf,new TextEncoder().encode('%PDF-1.4'));
 const path='/materials/review-queue?path='+encodeURIComponent(pdf);
 const response=await request(path);
 assert.equal(response.status,404);
 assert.equal((await response.json()).error,'Verified extraction queue unavailable');
 assert.equal((await request('/materials/review-queue?path='+encodeURIComponent('00000000-0000-4000-8000-000000000000/other.pdf'))).status,400);
 assert.equal((await request(path,'GET',{authorization:'Bearer invalid'})).status,403);
 objects.delete(pdf);
});


test('verified queue accepts the quoted ETag boto3 actually stores',async()=>{
 // Regression: the publisher stores ETag as boto3 returns it, quotes included,
 // while the R2 binding exposes .etag unquoted. Compared raw they never matched,
 // so this route failed for every book ever published, including the eight whose
 // attestations are already in R2.
 const pdf=uid+'/quoted-etag.pdf', queueKey=uid+'/_review_queues/quoted-etag.pdf.json';
 const digest='b'.repeat(64);
 const pdfBytes=new TextEncoder().encode('%PDF-1.4\nquoted');
 const queue={source_sha256:digest,r2_key:pdf,pdf_page_count:2,approval_enabled:false,
  pages:[{pdf_page:1,review_category:'image_content_review',characters:0,ocr_failed:false,has_images:true}]};
 const queueText=JSON.stringify(queue);
 const queueDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(queueText)))).map(b=>b.toString(16).padStart(2,'0')).join('');
 const savedGet=env.TEXTBOOKS.get,savedHead=env.TEXTBOOKS.head;
 env.TEXTBOOKS.head=async key=>key===pdf?{key:pdf,size:pdfBytes.length,etag:'abc123-36'}:savedHead(key);
 env.TEXTBOOKS.get=async key=>key===queueKey+'.source.json'?{text:async()=>JSON.stringify({schema_version:1,
   r2_key:pdf,source_sha256:digest,source_etag:'"abc123-36"',size_bytes:pdfBytes.length,queue_sha256:queueDigest})}:
  key===queueKey?{size:queueText.length,text:async()=>queueText}:savedGet(key);
 try{
  const response=await request('/materials/review-queue?path='+encodeURIComponent(pdf));
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.verified_source_binding,true);
  assert.equal(body.pages[0].pdf_page,1);
  // A genuinely different digest must still be rejected.
  env.TEXTBOOKS.head=async key=>key===pdf?{key:pdf,size:pdfBytes.length,etag:'different-9'}:savedHead(key);
  const bad=await request('/materials/review-queue?path='+encodeURIComponent(pdf));
  assert.equal(bad.status,409);
 }finally{env.TEXTBOOKS.get=savedGet;env.TEXTBOOKS.head=savedHead;}
});

test('verified queue returns only digest-bound metadata and rejects tampering',async()=>{
 const pdf=uid+'/verified-review.pdf', queueKey=uid+'/_review_queues/verified-review.pdf.json';
 const digest='a'.repeat(64);
 const pdfBytes=new TextEncoder().encode('%PDF-1.4\\nverified');
 const queue={source_sha256:digest,r2_key:pdf,pdf_page_count:3,approval_enabled:false,
  pages:[{pdf_page:2,review_category:'visual_blank_candidate_review',characters:0,ocr_failed:false,has_images:true,extra:'must-not-leak'}]};
 const savedGet=env.TEXTBOOKS.get,savedHead=env.TEXTBOOKS.head;
 env.TEXTBOOKS.head=async key=>key===pdf?{key:pdf,customMetadata:{sha256:digest},size:pdfBytes.length,etag:'etag-1'}:savedHead(key);
 env.TEXTBOOKS.get=async key=>key===queueKey+'.source.json'?{text:async()=>JSON.stringify({schema_version:1,r2_key:pdf,source_sha256:digest,source_etag:'etag-1',size_bytes:pdfBytes.length,queue_sha256:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(queue))))).map(b=>b.toString(16).padStart(2,'0')).join('')})}:key===queueKey?{size:JSON.stringify(queue).length,text:async()=>JSON.stringify(queue)}:
  key===pdf?{body:pdfBytes,text:async()=>new TextDecoder().decode(pdfBytes)}:savedGet(key);
 try{
  const path='/materials/review-queue?path='+encodeURIComponent(pdf);
  let response=await request(path);assert.equal(response.status,200);
  const body=await response.json();assert.equal(body.verified_source_binding,true);
  assert.equal(body.approval_enabled,false);assert.equal(body.pages[0].pdf_page,2);
  assert.equal(body.pages[0].extra,undefined);
  queue.source_sha256='b'.repeat(64);
  assert.equal((await request(path)).status,409);
  queue.source_sha256=digest;queue.pages[0].review_category='approved';
  assert.equal((await request(path)).status,409);
  queue.pages[0].review_category='visual_blank_candidate_review';queue.pages.push({...queue.pages[0]});
  assert.equal((await request(path)).status,409);
 }finally{env.TEXTBOOKS.get=savedGet;env.TEXTBOOKS.head=savedHead}
});


test('verified PDF preview checks source bytes, queue attestation and owner isolation',async()=>{
 const pdf=uid+'/source-bound-preview.pdf',queueKey=uid+'/_review_queues/source-bound-preview.pdf.json';
 const data=new TextEncoder().encode('%PDF-1.4\\nverified preview');
 const hex=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',value))).map(b=>b.toString(16).padStart(2,'0')).join('');
 const sha=await hex(data);
 const queue={r2_key:pdf,source_sha256:sha,approval_enabled:false,pdf_page_count:1,pages:[]};
 const qbytes=new TextEncoder().encode(JSON.stringify(queue));
 const att={schema_version:1,r2_key:pdf,source_sha256:sha,source_etag:'etag-stable',size_bytes:data.length,queue_sha256:await hex(qbytes)};
 const oldGet=env.TEXTBOOKS.get,oldHead=env.TEXTBOOKS.head;
 let sourceData=data,etag='etag-stable';
 env.TEXTBOOKS.head=async key=>key===pdf?{size:sourceData.length,etag}:oldHead(key);
 env.TEXTBOOKS.get=async key=>{
  if(key===pdf)return {size:sourceData.length,etag,arrayBuffer:async()=>sourceData.buffer.slice(sourceData.byteOffset,sourceData.byteOffset+sourceData.byteLength)};
  if(key===queueKey)return {size:qbytes.length,arrayBuffer:async()=>qbytes.buffer.slice(qbytes.byteOffset,qbytes.byteOffset+qbytes.byteLength)};
  if(key===queueKey+'.source.json')return {text:async()=>JSON.stringify(att)};
  return oldGet(key);
 };
 const path='/materials/verified-review-pdf?path='+encodeURIComponent(pdf);
 try{
  let r=await request(path);assert.equal(r.status,200);assert.equal(r.headers.get('x-review-approval-enabled'),'false');
  assert.equal(r.headers.get('x-verified-source-sha256'),sha);assert.match(await r.text(),/^%PDF-/);
  assert.equal((await request(path,'GET',{authorization:'Bearer invalid'})).status,403);
  assert.equal((await request('/materials/verified-review-pdf?path='+encodeURIComponent('00000000-0000-4000-8000-000000000000/other.pdf'))).status,400);
  sourceData=new TextEncoder().encode('%PDF-1.4\\nchanged content');
  assert.equal((await request(path)).status,409);
  sourceData=data;
  etag='new-etag';
  assert.equal((await request(path)).status,409);
  etag='etag-stable';
  att.queue_sha256='0'.repeat(64);
  assert.equal((await request(path)).status,409);
 }finally{env.TEXTBOOKS.get=oldGet;env.TEXTBOOKS.head=oldHead}
});


test('verified PDF endpoint rejects invalid attested page metadata and queue byte mismatches',async()=>{
 const pdf=uid+'/invalid-attested-pages.pdf',queueKey=uid+'/_review_queues/invalid-attested-pages.pdf.json';
 const data=new TextEncoder().encode('%PDF-1.4\\nfixture');
 const digest=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b))).map(x=>x.toString(16).padStart(2,'0')).join('');
 const sha=await digest(data);
 const base={r2_key:pdf,source_sha256:sha,approval_enabled:false,pdf_page_count:2,pages:[]};
 const oldGet=env.TEXTBOOKS.get,oldHead=env.TEXTBOOKS.head;
 let queue=base,declaredLength=null;
 const queueBytes=()=>new TextEncoder().encode(JSON.stringify(queue));
 env.TEXTBOOKS.head=async key=>key===pdf?{size:data.length,etag:'stable'}:oldHead(key);
 env.TEXTBOOKS.get=async key=>{
  if(key===pdf)return {size:data.length,etag:'stable',arrayBuffer:async()=>data.slice().buffer};
  if(key===queueKey)return {size:declaredLength??queueBytes().length,arrayBuffer:async()=>queueBytes().buffer};
  if(key===queueKey+'.source.json')return {text:async()=>JSON.stringify({schema_version:1,r2_key:pdf,source_sha256:sha,source_etag:'stable',size_bytes:data.length,queue_sha256:await digest(queueBytes())})};
  return oldGet(key);
 };
 const path='/materials/verified-review-pdf?path='+encodeURIComponent(pdf);
 const page={pdf_page:1,review_category:'ocr_error',characters:0};
 try{
  for(const pages of [[page,page],[{...page,pdf_page:3}],[{...page,review_category:'approved'}],[{...page,characters:-1}]]){
   queue={...base,pages};
   assert.equal((await request(path)).status,409);
  }
  queue={...base,pages:[page]};
  assert.equal((await request(path)).status,200);
  declaredLength=queueBytes().length+1;
  assert.equal((await request(path)).status,409);
  declaredLength=null;
 }finally{env.TEXTBOOKS.get=oldGet;env.TEXTBOOKS.head=oldHead}
});
