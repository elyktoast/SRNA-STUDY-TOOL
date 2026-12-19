import {startReviewer} from './container-start.js';
import {batchRoute, isBatchPath} from './mc-batch.js';
// Staging-only gateway for a private reviewer container binding.
// Called only after the existing private relay's HMAC authentication.
export const SEMANTIC_MODEL='@cf/baai/bge-m3';
const fallbackReviewer='openai/gpt-oss-120b';
const fallbackReviewSteps=new Set(['blind_review','options_only_review','option_review','explanation_review']);
const editorialFallbackModels=new Set(['qwen/qwen3.8-27b']);
// This is a routing hint per Worker isolate. Never cache judgments or source material.
const reviewerCooldowns=new WeakMap();
export async function semanticEmbeddings(payload,env){
 const reply=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
 if(env.STAGING_ONLY!=='true'||env.AI_EMBEDDING_RELAY_OPT_IN!=='true'||!env.SEMANTIC_AI?.run)return reply(503,{error:'relay_disabled'});
 if(!payload||Object.keys(payload).sort().join(',')!=='model,task,text'||payload.task!=='semantic_embeddings'||payload.model!==SEMANTIC_MODEL
  ||!Array.isArray(payload.text)||payload.text.length<1||payload.text.length>32
  ||payload.text.some(t=>typeof t!=='string'||!t.trim()||t.length>10000)
  ||payload.text.reduce((n,t)=>n+t.length,0)>128000
  ||(Math.max(...payload.text.map(t=>new TextEncoder().encode(t).byteLength))+16)*payload.text.length>48000)return reply(400,{error:'invalid_provider_payload'});
 try{
  const result=await env.SEMANTIC_AI.run(SEMANTIC_MODEL,{text:payload.text});
  const data=result?.data;
  if(!Array.isArray(data)||data.length!==payload.text.length||data.some(v=>!Array.isArray(v)||v.length!==1024||v.some(x=>typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>1e100)||!v.some(x=>x!==0)))
   return reply(502,{error:'provider_failed',rule:'PROVIDER_UPSTREAM'});
  // Never log question stems, vectors, provider responses or credentials.
  return reply(200,{model:SEMANTIC_MODEL,shape:[data.length,1024],data});
 }catch(error){
  if(/max context reached|model supports only/i.test(String(error?.message||'')))return reply(413,{error:'provider_failed',rule:'PROVIDER_REQUEST_REJECTED'});
  return reply(503,{error:'relay_network'});
 }
}

// Deliberately no public backend URL, receipt, or approval routes.
const ORIGIN = 'https://staging.srnastudytool.com';
const PROJECT = 'https://xqyasyambwdyhsjkftqu.supabase.co';
const paths = new Set(['/review/manifest', '/review/page.png', '/review/acknowledge', '/review/approve', '/generation/preflight', '/generation/lecture-plan', '/generation/lecture-file-plan', '/generation/blueprint-plan', '/generation/screen-external', '/generation/one', '/generation/provider-check', '/generation/index-readiness', '/generation/checkpoint-readiness', '/generation/textbooks']);
const draftPath = /^\/generation\/drafts(?:\/[0-9a-fA-F-]{36}(?:\/review|\/revalidate|\/revisions|\/complete-options)?)?$/;
const common = {'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','X-Review-Approval-Enabled':'false'};
function respond(status,origin,body=''){return baseRespond(status,origin,body);}
function baseRespond(status,origin,body=''){
 const headers={...common,'Content-Type':'application/json'};
 if(origin===ORIGIN){headers['Access-Control-Allow-Origin']=ORIGIN;headers.Vary='Origin';}
 return new Response(status===204?null:body,{status,headers});
}
async function safeRateDiagnostic(response){
 // Expose only a fixed limit dimension and numeric counters, never raw errors.
 const reader=response.body?.getReader();if(!reader)return {};
 let size=0;const chunks=[];
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>4096)return {};chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const message=JSON.parse(new TextDecoder().decode(bytes))?.error?.message;
  if(typeof message!=='string')return {};
  const dimension=/tokens per minute|\bTPM\b/i.test(message)?'tokens_per_minute':/tokens per day|\bTPD\b/i.test(message)?'tokens_per_day':/requests per minute|\bRPM\b/i.test(message)?'requests_per_minute':/requests per day|\bRPD\b/i.test(message)?'requests_per_day':'unknown';
  const counts={};for(const label of ['limit','used','requested']){const match=message.match(new RegExp('\\b'+label+'\\s*:?\\s*(\\d{1,10})(?!\\d|\\.\\d)','i'));if(match&&Number(match[1])<=1e9)counts[label]=Number(match[1]);}
  const retry=message.match(/\btry again in\s+(\d{1,4}(?:\.\d{1,20})?)(ms|s)\b/i);
  const retrySeconds=retry?Math.ceil(Number(retry[1])/(retry[2].toLowerCase()==='ms'?1000:1)):null;
  return {rate_limit_dimension:dimension,...counts,...(retrySeconds!==null&&retrySeconds>=1&&retrySeconds<=3600?{retry_after_seconds:retrySeconds}:{})};
 }catch{return {};}finally{await reader.cancel().catch(()=>{});}
}
async function safeRequestDiagnostic(response){
 // Read a bounded private response, return only known machine categories.
 const reader=response.body?.getReader();if(!reader)return {};
 let size=0;const chunks=[];
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536)return {};chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const error=JSON.parse(new TextDecoder().decode(bytes))?.error;
  const codes=['json_validate_failed','context_length_exceeded','invalid_request_error','invalid_json_schema','model_not_found'];
  const params=['reasoning_effort','max_tokens','max_completion_tokens','response_format'];
  const shape={};
  if(error?.code==='json_validate_failed'&&typeof error.failed_generation==='string'){
   shape.failed_generation_chars=error.failed_generation.length;
   try{const value=JSON.parse(error.failed_generation);shape.failed_json_shape=value&&typeof value==='object'&&!Array.isArray(value)?'object':'other_json';
    if(shape.failed_json_shape==='object'){
     const known=['objective','mechanism','relevance','misconception','counterfactual','evidence_ids','choice_plan','core_concept','why_key_wins','trap','distractor_breakdown','counterfactual_test','rationale','draft','item','concept_card'];
     shape.failed_known_fields=known.filter(k=>Object.hasOwn(value,k));
     shape.failed_unknown_field_count=Object.keys(value).filter(k=>!known.includes(k)).length;
    }
   }
   catch{shape.failed_json_shape='invalid_json';}
  }
  if(error?.param==='response_format'&&typeof error.message==='string'){
   // Fixed vocabulary only; never log a provider message or failed generation.
   shape.schema_keywords=['anyOf','minItems','maxItems','additionalProperties','required','type','enum','null']
    .filter(word=>error.message.includes(word));
  }
  return {...shape,...(codes.includes(error?.code)?{provider_error_code:error.code}:{}),...(params.includes(error?.param)?{provider_error_param:error.param}:{})};
 }catch{return {};}finally{await reader.cancel().catch(()=>{});}
}
// Signed server-to-server relay: no browser bearer, no provider key in the container request.
function relayFailure(error,provider,step){
 const name=String(error?.name||'');
 const reason=String(error?.message||'').toLowerCase();
 const timeout=name==='TimeoutError'||name==='AbortError'||/timed out|timeout/.test(reason);
 const category=timeout?'timeout':name==='TypeError'?'network':'runtime';
 // Never log credentials, request bodies, URLs or provider exception messages.
 console.error('staging_relay_failure',JSON.stringify({provider,step,category}));
 return respond(503,null,JSON.stringify({error:timeout?'relay_timeout':'relay_network',category}));
}
async function relayGroq(request,env){
 // Every refusal names its fixed error code in the log (no payload text), so a
 // provider change that trips a check is visible without reading the request.
 const respond=(status,origin,body='')=>{if(status>=400)console.error('staging_relay_refused',status,String(body).slice(0,160));return baseRespond(status,origin,body);};
 if(env.STAGING_ONLY!=='true'||env.AI_GENERATION_OPT_IN!=='true'||!env.AI_PROVIDER_API_KEY||!env.STAGING_RECEIPT_SIGNING_SECRET)return respond(503,null,'{"error":"relay_disabled"}');
 if(request.method!=='POST'||request.headers.get('Content-Type')!=='application/json')return respond(405,null,'{"error":"method_not_allowed"}');
 const length=Number(request.headers.get('Content-Length')||0);
 if(length>524288)return respond(413,null,'{"error":"request_too_large"}');
 const bytes=new Uint8Array(await request.arrayBuffer());
 if(bytes.length>524288)return respond(413,null,'{"error":"request_too_large"}');
 const timestamp=request.headers.get('X-Relay-Timestamp')||'';
 const signature=request.headers.get('X-Relay-Signature')||'';
 if(!/^\d{10}$/.test(timestamp)||Math.abs(Date.now()/1000-Number(timestamp))>30||!/^\b[a-f0-9]{64}\b$/.test(signature))return respond(403,null,'{"error":"forbidden"}');
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.STAGING_RECEIPT_SIGNING_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const prefix=new TextEncoder().encode('srna-groq-relay-v1\n'+timestamp+'\n');
 const signed=new Uint8Array(prefix.length+bytes.length);signed.set(prefix);signed.set(bytes,prefix.length);
 const expected=new Uint8Array(await crypto.subtle.sign('HMAC',key,signed));
 const received=new Uint8Array(signature.match(/../g).map(x=>parseInt(x,16)));
 let mismatch=0;for(let i=0;i<32;i++)mismatch|=expected[i]^received[i];
 if(mismatch)return respond(403,null,'{"error":"forbidden"}');
 let payload;try{payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}catch{return respond(400,null,'{"error":"invalid_json"}')}
 if(payload?.task==='semantic_embeddings')return semanticEmbeddings(payload,env);
 if(payload?.diagnostic==='groq_models'&&Object.keys(payload).length===1){
  try{
   const response=await fetch('https://api.groq.com/openai/v1/models',{method:'GET',headers:{Authorization:'Bearer '+env.AI_PROVIDER_API_KEY},redirect:'manual',signal:AbortSignal.timeout(8000)});
   const status=response.status;
   return respond(200,null,JSON.stringify({check:'groq_models_via_signed_relay',provider_status:[200,401,403,429].includes(status)?status:0,rule:status===200?'OK':status===401?'PROVIDER_AUTH':status===403?'PROVIDER_FORBIDDEN':status===429?'PROVIDER_RATE_LIMIT':'PROVIDER_OTHER',generation_performed:false}));
  }catch{return respond(503,null,'{"error":"relay_network"}')}
 }
 // Gemini remains disabled, including signed metadata diagnostics.
 if(payload?.diagnostic==='hybrid_models')return respond(503,null,'{"error":"relay_disabled"}');
 // A separately opted-in, signed calibration caller may compare one fixed
 // candidate for read-only review steps. Normal generation keeps its reviewer.
 const calibrationTag=payload?.srna_reviewer_calibration;
 const candidateCalibration=env.AI_REVIEWER_CALIBRATION_OPT_IN==='true'
  &&env.AI_REVIEWER_CALIBRATION_MODEL==='openai/gpt-oss-120b'
  &&payload?.model===env.AI_REVIEWER_CALIBRATION_MODEL&&calibrationTag==='fixed-controls-v1';
 if(calibrationTag!==undefined&&!candidateCalibration)return respond(400,null,'{"error":"invalid_calibration"}');
 // Free tiers cap each model's daily requests, so the 5-trial cue test can run
  // on its own model instead of spending the blind reviewer's allowance.
  const optionsOnlyModel=/^[a-z0-9-]+\/[a-z0-9.-]+$/.test(env.AI_OPTIONS_ONLY_MODEL||'')&&env.AI_OPTIONS_ONLY_MODEL!==env.AI_GENERATOR_MODEL?env.AI_OPTIONS_ONLY_MODEL:'';
 if(!([env.AI_GENERATOR_MODEL, ...((env.AI_BLIND_REVIEW_OPT_IN==='true'||env.AI_OPTION_REVIEW_OPT_IN==='true'||env.AI_EXPLANATION_REVIEW_OPT_IN==='true')?[env.AI_REVIEWER_MODEL]:[]),...(env.AI_EXPLANATION_REVIEW_OPT_IN==='true'?[env.AI_EDITORIAL_REVIEWER_MODEL]:[]),...(candidateCalibration?[env.AI_REVIEWER_CALIBRATION_MODEL]:[]),...(env.AI_WEAK_SOLVER_OPT_IN==='true'?[env.AI_WEAK_SOLVER_MODEL]:[]),...(env.AI_AUDIT_OPT_IN==='true'?[env.AI_AUDITOR_MODEL]:[]),...(optionsOnlyModel?[optionsOnlyModel]:[])].includes(payload?.model))||!Array.isArray(payload.messages)||payload.messages.length!==2||payload.messages[0]?.role!=='system'||payload.messages[1]?.role!=='user'||typeof payload.messages[1]?.content!=='string'||payload.messages[1].content.length>300000||!Number.isInteger(payload.max_tokens)||payload.max_tokens<256||payload.max_tokens>8192||payload.temperature!==0.2&&payload.temperature!==0)return respond(400,null,'{"error":"invalid_provider_payload"}');
 let step;try{step=JSON.parse(payload.messages[1].content)}catch{return respond(400,null,'{"error":"invalid_step"}')}
 if(candidateCalibration&&(!['blind_review','explanation_review'].includes(step?.step)
  ||payload.max_tokens>1800||payload.messages[1].content.length>20000))return respond(400,null,'{"error":"invalid_calibration"}');
 const activeReviewerModel=candidateCalibration?env.AI_REVIEWER_CALIBRATION_MODEL:env.AI_REVIEWER_MODEL;
 delete payload.srna_reviewer_calibration;
 if(!['retrieval_plan','concept_card','item_draft','rationale','rewrite','blind_review','option_review','explanation_review','editorial_review','options_only_review','weak_solve','audit_review','corroboration_review','repeat_review'].includes(step?.step)||step.rules_version!=='2.0'||step.auto_publish!==false||(step.step==='rewrite'&&env.AI_REWRITE_OPT_IN!=='true')||(['blind_review','options_only_review'].includes(step.step)&&env.AI_BLIND_REVIEW_OPT_IN!=='true')||(step.step==='option_review'&&env.AI_OPTION_REVIEW_OPT_IN!=='true')||(step.step==='explanation_review'&&(env.AI_EXPLANATION_REVIEW_OPT_IN!=='true'||step.independent!==true||payload.model!==activeReviewerModel||payload.model===env.AI_GENERATOR_MODEL))||(step.step==='editorial_review'&&(env.AI_EXPLANATION_REVIEW_OPT_IN!=='true'||step.independent!==true||payload.model!==env.AI_EDITORIAL_REVIEWER_MODEL||payload.model===env.AI_GENERATOR_MODEL))||(step.step==='audit_review'&&(env.AI_AUDIT_OPT_IN!=='true'||step.independent!==true||payload.model!==env.AI_AUDITOR_MODEL||[env.AI_GENERATOR_MODEL,env.AI_REVIEWER_MODEL,env.AI_EDITORIAL_REVIEWER_MODEL].includes(payload.model)))||(step.step==='corroboration_review'&&(env.AI_CROSS_BOOK_OPT_IN!=='true'||step.independent!==true||payload.model!==activeReviewerModel||payload.model===env.AI_GENERATOR_MODEL||payload.max_tokens>1400))||(step.step==='repeat_review'&&(env.AI_REPEAT_REVIEW_OPT_IN!=='true'||step.independent!==true||payload.model!==activeReviewerModel||payload.model===env.AI_GENERATOR_MODEL||payload.max_tokens>700))||(step.step==='weak_solve'&&(env.AI_WEAK_SOLVER_OPT_IN!=='true'||step.independent!==true||payload.model!==env.AI_WEAK_SOLVER_MODEL||payload.model===env.AI_GENERATOR_MODEL))||(['blind_review','option_review','options_only_review'].includes(step.step)&&(payload.model!==(step.step==='options_only_review'&&optionsOnlyModel?optionsOnlyModel:activeReviewerModel)||payload.model===env.AI_GENERATOR_MODEL||(step.step==='options_only_review'?step.independent!==true:step.blind!==true)))||(!['blind_review','option_review','explanation_review','editorial_review','options_only_review','weak_solve','audit_review','corroboration_review','repeat_review'].includes(step.step)&&payload.model!==env.AI_GENERATOR_MODEL))return respond(400,null,'{"error":"invalid_step"}');
 if(step.step==='retrieval_plan'&&(env.AI_SOURCE_DISCOVERY_OPT_IN!=='true'||step.format!=='MC'||typeof step.topic!=='string'||(!step.topic.trim()||step.topic.length>500)||payload.max_tokens>512||Object.keys(step).sort().join(',')!=='auto_publish,format,rules_version,step,topic'))return respond(400,null,'{"error":"invalid_step"}');
 const tagged=Object.hasOwn(payload,'srna_item_id');
 const itemId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(payload.srna_item_id||'') ? payload.srna_item_id : undefined;
 delete payload.srna_item_id;
 let usage;
 const recordUsage=value=>{
  const metrics={};
  for(const name of ['prompt_tokens','completion_tokens','total_tokens']){
   const count=value?.[name];
   if(Number.isSafeInteger(count)&&count>=0&&count<=1_000_000)metrics[name]=count;
  }
  if(Object.keys(metrics).length)usage=metrics;
 };
 const started=Date.now();const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),55000);
 let activeProvider='unknown';let activeModel='none';let providerStatus=0;
 try{
  const hybrid=env.AI_HYBRID_ENABLED==='true';
  if(env.AI_AUTHORING_PROVIDER!==undefined&&!['groq','cloudflare','gemini'].includes(env.AI_AUTHORING_PROVIDER))return respond(503,null,'{"error":"relay_disabled"}');
  // Free-only mode (Kyle, Dec 18): no paid Workers AI model call is ever made.
  // Writing goes to Gemini's free tier, every review to Groq's free tier; a
  // daily limit ends the day's batch instead of falling back to a paid model.
  const freeOnly=env.AI_FREE_ONLY==='true';
  const authoring=['retrieval_plan','concept_card','item_draft','rationale','rewrite'].includes(step.step);
  const cloudflareAuthoring=env.AI_AUTHORING_PROVIDER==='cloudflare'&&authoring;
  const geminiAuthoring=env.AI_AUTHORING_PROVIDER==='gemini'&&authoring;
  if(freeOnly&&cloudflareAuthoring)return respond(503,null,'{"error":"paid_provider_blocked"}');
  if(geminiAuthoring&&(!env.AI_GEMINI_API_KEY||!/^gemini-[a-zA-Z0-9.-]+$/.test(env.AI_GENERATOR_MODEL||'')))return respond(503,null,'{"error":"relay_disabled"}');
  if(cloudflareAuthoring&&env.AI_CLOUDFLARE_MODEL!=='@cf/'+env.AI_GENERATOR_MODEL)return respond(503,null,'{"error":"relay_disabled"}');
  let provider=geminiAuthoring?'gemini-openai':cloudflareAuthoring||(env.AI_AUTHORING_PROVIDER===undefined&&hybrid&&step.step==='concept_card')?'cloudflare':'groq';
  if(freeOnly&&provider==='cloudflare')return respond(503,null,'{"error":"paid_provider_blocked"}');
  activeProvider=provider;activeModel=provider==='cloudflare'?env.AI_CLOUDFLARE_MODEL||'none':['groq','gemini-openai'].includes(provider)?payload.model:'none';
  if(provider==='gemini'&&(!env.AI_GEMINI_API_KEY||!/^gemini-[a-zA-Z0-9.-]+$/.test(env.AI_GEMINI_MODEL||'')))return respond(503,null,'{"error":"relay_disabled"}');
  if(provider==='cloudflare'&&(!env.AI_CLOUDFLARE_ACCOUNT_ID||!env.AI_CLOUDFLARE_API_TOKEN||!/^@[a-zA-Z0-9/_.-]+$/.test(env.AI_CLOUDFLARE_MODEL||'')))return respond(503,null,'{"error":"relay_disabled"}');
  const input=payload.messages[0].content+'\n'+payload.messages[1].content;
  const target=provider==='gemini'?'https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(env.AI_GEMINI_MODEL)+':generateContent':provider==='cloudflare'?'https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.AI_CLOUDFLARE_ACCOUNT_ID)+'/ai/run/'+env.AI_CLOUDFLARE_MODEL:provider==='gemini-openai'?'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions':'https://api.groq.com/openai/v1/chat/completions';
  const providerHeaders=provider==='gemini'?{'x-goog-api-key':env.AI_GEMINI_API_KEY,'Content-Type':'application/json'}:provider==='cloudflare'?{Authorization:'Bearer '+env.AI_CLOUDFLARE_API_TOKEN,'Content-Type':'application/json'}:provider==='gemini-openai'?{Authorization:'Bearer '+env.AI_GEMINI_API_KEY,'Content-Type':'application/json'}:{Authorization:'Bearer '+env.AI_PROVIDER_API_KEY,'Content-Type':'application/json'};
  // Qwen's default thinking consumes the same completion budget as the JSON.
  // Keep the original roles and reserve the bounded budget for the step result.
  // Deterministic evidence checks and independent review still run downstream.
  const qwenJson=provider==='cloudflare'&&env.AI_CLOUDFLARE_MODEL==='@cf/qwen/qwen3.8-27b';
  const groqOss=provider==='groq'&&/^openai\/gpt-oss-(?:120b|20b)$/.test(payload.model);
  const groqQwen=provider==='groq'&&payload.model==='qwen/qwen3.8-27b';
  const cloudflareOss=cloudflareAuthoring&&/^openai\/gpt-oss-(?:120b|20b)$/.test(payload.model);
  // Structured-output authoring models on Workers AI. Both take the plain
  // OpenAI json_schema response format and low reasoning effort.
  const cloudflareGlm=cloudflareAuthoring&&['zai-org/glm-5.3','deepseek-ai/deepseek-v4.1-flash-1017'].includes(payload.model);
  const schemaOss=groqOss||cloudflareOss||cloudflareGlm||geminiAuthoring;
  // Constrain the existing six-field planning object; this does not grade facts.
  const conceptFormat=schemaOss&&payload.model===env.AI_GENERATOR_MODEL&&step.step==='concept_card'
   ?{type:'json_schema',json_schema:{name:'srna_concept_card_v2',strict:true,schema:{type:'object',
     properties:{...Object.fromEntries(['objective','mechanism','relevance','misconception','counterfactual'].map(k=>[k,{type:'string'}])),evidence_ids:{type:'array',items:{type:'string'}}},
     required:['objective','mechanism','relevance','misconception','counterfactual','evidence_ids'],additionalProperties:false}}}
   :{type:'json_object'};
  if(conceptFormat.type==='json_schema'&&step.format==='MC'){
   const properties=conceptFormat.json_schema.schema.properties;
   properties.choice_plan={type:'object',properties:{response_variables:{type:'array',minItems:1,maxItems:2,items:{type:'string',maxLength:80},description:'One clinical response/category for ordinary single-best-answer choices, or two related clinical components for a genuinely paired concept. Never force an unrelated second variable or use generic type, direction, or value axes.'},stem_condition:{type:'string',maxLength:200},alternate_condition:{type:'string',maxLength:200},lead_in:{type:'string',maxLength:200},
    key:{type:'array',items:{type:'string',enum:['A','B','C','D']}},alternate_key:{type:'array',items:{type:'string',enum:['A','B','C','D']}},
    options:{type:'array',items:{type:'object',properties:{id:{type:'string',enum:['A','B','C','D']},states:{type:'array',minItems:1,maxItems:2,items:{type:'string',maxLength:140}}},required:['id','states'],additionalProperties:false}}},
    required:['response_variables','stem_condition','alternate_condition','lead_in','key','alternate_key','options','option_grounding'],additionalProperties:false};
   const passageIds=(step.evidence||[]).map(p=>p.passage_id);
   if(typeof step.objective==='string')properties.objective={type:'string',enum:[step.objective]};
   if(passageIds.length)properties.evidence_ids={type:'array',minItems:1,maxItems:passageIds.length,items:{type:'string',enum:passageIds}};
   const spanIds=[...new Set((step.evidence||[]).flatMap(p=>(p.quote_spans||[]).map(s=>s.id)))];
   const grounding={type:'object',properties:{
    source_refs:{type:'array',minItems:1,maxItems:3,items:{type:'object',properties:{
     passage_id:{type:'string',...(passageIds.length?{enum:passageIds}:{})},
     span_ids:{type:'array',minItems:1,maxItems:3,items:{type:'string',...(spanIds.length?{enum:spanIds}:{})}}
    },required:['passage_id','span_ids'],additionalProperties:false}},
    explanation:{type:'string',minLength:1,maxLength:700}},
    required:['source_refs','explanation'],additionalProperties:false};
   properties.choice_plan.properties.option_grounding={type:'object',properties:Object.fromEntries(['A','B','C','D'].map(id=>[id,grounding])),required:['A','B','C','D'],additionalProperties:false};
   conceptFormat.json_schema.schema.required.push('choice_plan');
  }
  const rationaleIds=Array.isArray(step.draft?.options)?step.draft.options.map(o=>o?.id):[];
  const strictRationale=schemaOss&&payload.model===env.AI_GENERATOR_MODEL&&step.step==='rationale'&&['MC','MS'].includes(step.format)
   &&rationaleIds.length>=4&&rationaleIds.length<=6&&new Set(rationaleIds).size===rationaleIds.length&&rationaleIds.every(id=>/^[A-F]$/.test(id));
  const plannedRationale=strictRationale&&step.format==='MC'&&step.choice_plan&&typeof step.choice_plan==='object';
  const rationaleFormat=strictRationale?{type:'json_schema',json_schema:{name:'srna_rationale_with_counterfactual_v2',strict:true,schema:{type:'object',
   properties:{...Object.fromEntries(['core_concept','why_key_wins','trap'].map(k=>[k,{type:'string'}])),
    distractor_breakdown:{type:'object',properties:Object.fromEntries(rationaleIds.map(id=>[id,{type:'string'}])),required:rationaleIds,additionalProperties:false},
    counterfactual_test:{type:'object',properties:{from_text:{type:'string'},to_text:{type:'string'},expected_key:{type:'array',items:{type:'string',enum:rationaleIds}}},required:['from_text','to_text','expected_key'],additionalProperties:false}},
   required:['core_concept','why_key_wins','trap','distractor_breakdown','counterfactual_test'],additionalProperties:false}}}:conceptFormat;
  if(plannedRationale){
   delete rationaleFormat.json_schema.schema.properties.counterfactual_test;
   rationaleFormat.json_schema.schema.required=rationaleFormat.json_schema.schema.required.filter(k=>k!=='counterfactual_test');
  }
  if(plannedRationale&&step.choice_plan.option_grounding&&typeof step.choice_plan.option_grounding==='object'){
   delete rationaleFormat.json_schema.schema.properties.distractor_breakdown;
   rationaleFormat.json_schema.schema.required=rationaleFormat.json_schema.schema.required.filter(k=>k!=='distractor_breakdown');
  }
  let reviewFormat=rationaleFormat;
  if(step.step==='retrieval_plan')reviewFormat={type:'json_schema',json_schema:{name:'srna_source_search_plan_v1',strict:true,
   schema:{type:'object',properties:{focus_query:{type:'string',minLength:2,maxLength:100},
    alternative_queries:{type:'array',minItems:1,maxItems:3,items:{type:'string',minLength:2,maxLength:100}}},
    required:['focus_query','alternative_queries'],additionalProperties:false}}};
  if(step.step==='options_only_review'||step.step==='weak_solve'){
   const ids=Array.isArray(step.options)?step.options.map(o=>o?.id):[];
   const count=step.select_count;
   if(!['MC','MS'].includes(step.format)||ids.length<4||ids.length>6||new Set(ids).size!==ids.length||!ids.every(id=>typeof id==='string'&&/^[A-F]$/.test(id))||!Number.isInteger(count)||(step.format==='MC'?count!==1:![2,3].includes(count)))return respond(400,null,'{"error":"invalid_step"}');
   if(groqQwen||groqOss)reviewFormat={type:'json_schema',json_schema:{name:'srna_options_only_v2',strict:true,schema:{type:'object',properties:{key:{type:'array',minItems:count,maxItems:count,items:{type:'string',enum:ids}}},required:['key'],additionalProperties:false}}};
  }
  if((groqQwen||groqOss)&&step.step==='option_review'&&step.format==='MC'){
   const allIds=Array.isArray(step.options)?step.options.map(o=>o?.id):[];
   const target=step.target_option;
   const optionIds=target===undefined?allIds:[target];
   const passages=Array.isArray(step.source_passages)?step.source_passages:[];
   const byId=new Map(passages.map(p=>[p?.passage_id,p]));
   const audits=step.retrieval?.option_audits;
   if(allIds.length!==4||allIds.some((id,index)=>id!=='ABCD'[index])||
      (target!==undefined&&!allIds.includes(target))||
      !Array.isArray(audits)||audits.length!==optionIds.length||new Set(audits.map(a=>a.option_id)).size!==optionIds.length||
      byId.size!==passages.length||!passages.length)return respond(400,null,'{"error":"invalid_step"}');
   const properties={};
   for(const id of optionIds){
    const allowed=audits.find(a=>a.option_id===id)?.retrieved_passage_ids;
    if(!Array.isArray(allowed)||!allowed.length||new Set(allowed).size!==allowed.length)return respond(400,null,'{"error":"invalid_step"}');
    const references=[];
    for(const pid of allowed){
     const spans=byId.get(pid)?.quote_spans?.map(q=>q?.id);
     if(typeof pid!=='string'||!Array.isArray(spans)||!spans.length||spans.some(q=>typeof q!=='string')||new Set(spans).size!==spans.length)return respond(400,null,'{"error":"invalid_step"}');
     references.push(...spans.map(sid=>pid+':'+sid));
    }
    // The live provider rejected nested anyOf. Use nullable fields and keep
    // definite-answer citation requirements in the trusted backend validator.
    properties[id]={type:'object',properties:{
     answers_stem:{type:['boolean','null']},
     quote_refs:{type:['array','null'],minItems:1,maxItems:8,items:{type:'string',enum:references}},
     explanation:{type:'string'},source_conflict_found:{type:'boolean'}
    },required:['answers_stem','quote_refs','explanation','source_conflict_found'],additionalProperties:false};
   }
   reviewFormat={type:'json_schema',json_schema:{name:'srna_mc_scoped_option_review_v2',strict:true,schema:{type:'object',properties:{
    judgments:{type:'object',properties,required:optionIds,additionalProperties:false}
   },required:['judgments'],additionalProperties:false}}};
  }
  if((groqQwen||groqOss)&&step.step==='explanation_review'){
   const fields=step.fields,passages=step.source_passages;
   if(!Array.isArray(fields)||!fields.length||fields.length>20||new Set(fields.map(f=>f.id)).size!==fields.length||
      !Array.isArray(passages)||!passages.length)return respond(400,null,'{"error":"invalid_step"}');
   const byId=new Map(passages.map(p=>[p.passage_id,p]));
   if(byId.size!==passages.length)return respond(400,null,'{"error":"invalid_step"}');
   const properties={};
   for(const field of fields){
    if(typeof field.id!=='string'||!Array.isArray(field.passage_ids)||!field.passage_ids.length)
     return respond(400,null,'{"error":"invalid_step"}');
    const refs=[];
    for(const pid of field.passage_ids){
     const spans=byId.get(pid)?.quote_spans;
     if(!Array.isArray(spans)||!spans.length)return respond(400,null,'{"error":"invalid_step"}');
     for(const span of spans){if(typeof span.id!=='string')return respond(400,null,'{"error":"invalid_step"}');refs.push(pid+':'+span.id);}
    }
    properties[field.id]={type:'object',properties:{supported:{type:['boolean','null']},
     quote_refs:{type:['array','null'],minItems:1,maxItems:8,items:{type:'string',enum:[...new Set(refs)]}},
     reason:{type:'string'}},required:['supported','quote_refs','reason'],additionalProperties:false};
   }
   // Flat nullable fields match the live-compatible option protocol. The
   // backend still rejects definite support without valid field-scoped quotes.
   reviewFormat={type:'json_schema',json_schema:{name:'srna_scoped_explanation_review_v3',strict:true,
    schema:{type:'object',properties:{judgments:{type:'object',properties,required:fields.map(f=>f.id),additionalProperties:false}},
     required:['judgments'],additionalProperties:false}}};
  }
  // Gemini's OpenAI-compatible structured output takes a subset of JSON Schema:
  // drop length and count bounds, additionalProperties and strict, and turn
  // ['x','null'] unions into nullable. The backend still validates every field.
  const geminiSchema=node=>{
   if(Array.isArray(node))return node.map(geminiSchema);
   if(!node||typeof node!=='object')return node;
   const out={};
   for(const [key,value] of Object.entries(node)){
    if(['additionalProperties','minLength','maxLength','minItems','maxItems','strict'].includes(key))continue;
    if(key==='type'&&Array.isArray(value)){const kinds=value.filter(v=>v!=='null');out.type=kinds[0];if(kinds.length<value.length)out.nullable=true;continue;}
    out[key]=['properties','items','json_schema','schema'].includes(key)||typeof value==='object'?geminiSchema(value):value;
   }
   return out;
  };
  const geminiFormat=format=>format?.type==='json_schema'?{type:'json_schema',json_schema:{name:format.json_schema.name,schema:geminiSchema(format.json_schema.schema)}}:format;
  if(geminiAuthoring&&step.step!=='item_draft'&&/^gemini-[a-zA-Z0-9.-]+$/.test(env.AI_GEMINI_FALLBACK_MODEL||'')){
   // Gemini 3.8 Flash allows 20 free requests a day: keep them for the item
   // itself; plans, concept cards, rationales and rewrites use Flash-Lite.
   payload={...payload,model:env.AI_GEMINI_FALLBACK_MODEL};activeModel=payload.model;
  }
  const groqBody=geminiAuthoring?JSON.stringify({...payload,response_format:geminiFormat(reviewFormat),reasoning_effort:['concept_card','item_draft','rationale','rewrite'].includes(step.step)?'medium':'low'}):groqOss||groqQwen?JSON.stringify({...payload,response_format:reviewFormat,...(groqOss?{reasoning_effort:(payload.model===env.AI_GENERATOR_MODEL&&['concept_card','item_draft','rationale','rewrite'].includes(step.step))||step.step==='blind_review'?'medium':'low'}:{}),...(groqQwen&&step.step==='options_only_review'?{reasoning_effort:'none',reasoning_format:'hidden'}:{})}):(tagged?JSON.stringify(payload):bytes);
  const cloudflareFormat=step.step==='retrieval_plan'?reviewFormat:cloudflareGlm?rationaleFormat:cloudflareAuthoring&&rationaleFormat.type==='json_schema'?{type:'json_schema',json_schema:rationaleFormat.json_schema.schema}:{type:'json_object'};
  const providerBody=provider==='gemini'?JSON.stringify({contents:[{parts:[{text:input}]}],generationConfig:{temperature:0.2,maxOutputTokens:payload.max_tokens,responseMimeType:'application/json',thinkingConfig:{thinkingBudget:0}}}):provider==='cloudflare'?JSON.stringify({messages:payload.messages,max_tokens:payload.max_tokens,temperature:0.2,...((qwenJson||cloudflareAuthoring)?{response_format:cloudflareFormat}:{}),...(cloudflareOss?{reasoning_effort:'medium'}:cloudflareGlm?{reasoning_effort:payload.model.startsWith('deepseek-ai/')?'none':'low'}:{}),...(qwenJson?{chat_template_kwargs:{enable_thinking:false}}:{})}):groqBody;
  // The same reviewer model on Workers AI answers when Groq rejects a request
  // for rate limits. The editorial reviewer keeps its own distinct model.
  const editorialFallback=step.step==='editorial_review'&&payload.model===env.AI_EDITORIAL_REVIEWER_MODEL
   &&editorialFallbackModels.has(payload.model);
  const useReviewerFallback=provider==='groq'&&!candidateCalibration
   &&((payload.model===fallbackReviewer&&fallbackReviewSteps.has(step.step))||editorialFallback)
   &&env.AI_REVIEWER_RATE_LIMIT_FALLBACK==='true'&&!freeOnly
   &&env.AI_CLOUDFLARE_ACCOUNT_ID&&env.AI_CLOUDFLARE_API_TOKEN;
  const cooldowns=reviewerCooldowns.get(env)||new Map();
  const fallbackRequest=()=>{
   // Cloudflare's constrained decoder can stall on nullable citation fields.
   // The trusted backend still requires every judgment and validates its quote scope.
   const format=['option_review','explanation_review','editorial_review'].includes(step.step)?{type:'json_object'}:reviewFormat;
   provider='cloudflare-review';
   activeProvider='cloudflare';activeModel='@cf/'+payload.model;
   // The blind solve (original and counterfactual stems) reasons at medium:
   // at low it used a median of about 90 output tokens per answer.
   const thinking=editorialFallback?{chat_template_kwargs:{enable_thinking:false}}:{reasoning_effort:step.step==='blind_review'?'medium':'low'};
   return fetch('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.AI_CLOUDFLARE_ACCOUNT_ID)+'/ai/v1/chat/completions',{
    method:'POST',redirect:'manual',signal:controller.signal,
    headers:{Authorization:'Bearer '+env.AI_CLOUDFLARE_API_TOKEN,'Content-Type':'application/json'},
    body:JSON.stringify({model:activeModel,messages:payload.messages,max_tokens:payload.max_tokens,
     temperature:payload.temperature,...thinking,response_format:format}),
   });
  };
  let upstream;
  let fallbackCooldown;
  // Groq lists Qwen 3.8 as a preview model. With AI_EDITORIAL_PROVIDER set to
  // cloudflare, editorial review goes to the same model on Workers AI first.
  const editorialOnCloudflare=editorialFallback&&provider==='groq'&&!candidateCalibration
   &&env.AI_EDITORIAL_PROVIDER==='cloudflare'&&!freeOnly&&env.AI_CLOUDFLARE_ACCOUNT_ID&&env.AI_CLOUDFLARE_API_TOKEN;
  // Goals step 7: the independent auditor runs on Workers AI (a different
  // company's model from the writer and every reviewer).
  // The cross-book check runs there too: on Groq it shared the reviewer's rate
  // limit and most first-run checks ended PROVIDER_RATE_LIMIT.
  // A cross-book retry after a Workers AI failure asks for Groq instead.
  const auditOnCloudflare=(step.step==='audit_review'||(['corroboration_review','repeat_review'].includes(step.step)&&step.fallback!==true))&&!freeOnly&&env.AI_CLOUDFLARE_ACCOUNT_ID&&env.AI_CLOUDFLARE_API_TOKEN;
  if(auditOnCloudflare){
   provider='cloudflare-review';
   activeProvider='cloudflare';activeModel='@cf/'+payload.model;
   upstream=await fetch('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.AI_CLOUDFLARE_ACCOUNT_ID)+'/ai/v1/chat/completions',{
    method:'POST',redirect:'manual',signal:controller.signal,
    headers:{Authorization:'Bearer '+env.AI_CLOUDFLARE_API_TOKEN,'Content-Type':'application/json'},
    body:JSON.stringify({model:activeModel,messages:payload.messages,max_tokens:payload.max_tokens,
     temperature:payload.temperature,response_format:{type:'json_object'},
     ...(payload.model.startsWith('deepseek-ai/')?{reasoning_effort:'none'}:{})}),
   });
  }else if(editorialOnCloudflare||(useReviewerFallback&&(cooldowns.get(payload.model)||0)>Date.now())){
   upstream=await fallbackRequest();
  }else if(provider==='gemini'){
   // No ListModels calls on the generation hot path. Model IDs must be verified
   // separately with the signed hybrid_models diagnostic before configuration.
   const primary=env.AI_GEMINI_MODEL;
   const alternate=env.AI_GEMINI_FALLBACK_MODEL;
   const valid=id=>typeof id==='string'&&/^gemini-[a-zA-Z0-9.-]+$/.test(id)
     &&!/(?:image|tts|embedding)/i.test(id);
   const models=[primary];
   if(valid(alternate)&&alternate!==primary)models.push(alternate);
   for(let index=0;index<models.length;index++){
    const model=models[index];activeModel=model;
    upstream=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',
     {method:'POST',headers:providerHeaders,body:providerBody,redirect:'manual',signal:controller.signal});
    // Only definite 404 (model unavailable) and 429 (rate limit) may fall back.
    // Never retry ambiguous network failures, timeouts, 5xx, or malformed output.
    if(![404,429].includes(upstream.status)||index===models.length-1)break;
    await upstream.body?.cancel();
   }
  }else{
   upstream=null;
   // Free-only routing (Kyle, Dec 19): review steps can try other free providers
   // in order (AI_STEP_ROUTES, e.g. {"explanation_review":["mistral:mistral-medium-latest","default"]}).
   // A daily cap, a missing model or a provider error moves to the next route;
   // "default" is the configured route (Groq for reviews, Gemini for writing).
   let routes=[];
   try{const all=JSON.parse(env.AI_STEP_ROUTES||'{}');routes=freeOnly&&Array.isArray(all?.[step.step])?all[step.step].filter(r=>typeof r==='string').slice(0,5):[];}catch{routes=[];}
   const endpoints={mistral:['https://api.mistral.ai/v1/chat/completions',env.AI_MISTRAL_API_KEY],github:['https://models.github.ai/inference/chat/completions',env.AI_GITHUB_MODELS_TOKEN],openrouter:['https://openrouter.ai/api/v1/chat/completions',env.AI_OPENROUTER_API_KEY]};
   for(const [index,route] of routes.entries()){
    let name='default',model=payload.model,response;
    if(route==='default'){
     response=await fetch(target,{method:'POST',headers:providerHeaders,body:providerBody,redirect:'manual',signal:controller.signal});
     const alternate=env.AI_GEMINI_FALLBACK_MODEL;
     if(provider==='gemini-openai'&&response.status===429&&/^gemini-[a-zA-Z0-9.-]+$/.test(alternate||'')&&alternate!==payload.model){
      // The day's Gemini 3.8 Flash requests are spent: Flash-Lite before any other provider.
      await response.body?.cancel();activeModel=alternate;
      response=await fetch(target,{method:'POST',headers:providerHeaders,body:JSON.stringify({...JSON.parse(providerBody),model:alternate}),redirect:'manual',signal:controller.signal});
     }
    }else{
     const split=route.indexOf(':');name=route.slice(0,split);model=route.slice(split+1);
     const [url,key]=endpoints[name]||[];
     if(!url||!key||!/^[a-zA-Z0-9][a-zA-Z0-9._:\/-]{1,80}$/.test(model))continue;
     const body=JSON.parse(providerBody);body.model=model;
     if(name==='openrouter'){
      // OpenRouter's free Nemotron models reason before answering and stopped at
      // the step's token cap; give them room and ask for brief reasoning.
      body.max_tokens=Math.min(16000,Math.max(6000,3*(Number(body.max_tokens)||2000)));body.reasoning={effort:'low'};
     }
     for(const extra of ['reasoning_effort','reasoning_format','include_reasoning','service_tier'])delete body[extra];
     if(body.response_format?.type==='json_schema')body.response_format=name==='mistral'?geminiFormat(body.response_format):name==='openrouter'&&/^nvidia\//.test(model)?{type:'json_object'}:body.response_format;
     response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'manual',signal:controller.signal});
    }
    console.log('staging_route_attempt',JSON.stringify({step:step.step,route:name,model,status:response.status}));
    if(response.ok||index===routes.length-1||![400,401,402,403,404,408,413,422,429,500,502,503,504].includes(response.status)){
     upstream=response;if(name!=='default'){activeProvider=name;activeModel=model;}break;
    }
    if(name!=='default'){
     // Provider error text names the refused parameter; it does not echo the prompt.
     const text=await response.text().catch(()=>'');
     console.error('staging_route_refused',JSON.stringify({step:step.step,route:name,model,status:response.status,detail:text.replace(/[^\x20-\x7e]/g,' ').slice(0,240)}));
    }else await response.body?.cancel();
   }
   if(!upstream)upstream=await fetch(target,{method:'POST',headers:providerHeaders,body:providerBody,redirect:'manual',signal:controller.signal});
   const geminiAlternate=env.AI_GEMINI_FALLBACK_MODEL;
   if(!routes.length&&provider==='gemini-openai'&&upstream.status===429&&/^gemini-[a-zA-Z0-9.-]+$/.test(geminiAlternate||'')&&geminiAlternate!==payload.model){
    // Free-tier limits are per model: a writer call the main Flash model
    // refuses goes once to the alternate Flash model, never to a paid one.
    await upstream.body?.cancel();activeModel=geminiAlternate;
    upstream=await fetch(target,{method:'POST',headers:providerHeaders,body:JSON.stringify({...JSON.parse(providerBody),model:geminiAlternate}),redirect:'manual',signal:controller.signal});
   }
   if(useReviewerFallback&&upstream.status===429){
    // A definite rejection produced no judgment. Do not replay a timeout,
    // malformed response, or any completed provider call.
    const limit=await safeRateDiagnostic(upstream);
    console.log('staging_reviewer_fallback',JSON.stringify({step:step.step,dimension:limit.rate_limit_dimension||'unknown'}));
    fallbackCooldown=limit.rate_limit_dimension?.endsWith('_per_day')?60000:0;
    upstream=await fallbackRequest();
   }
  }
  if(!upstream)return respond(503,null,'{"error":"relay_network"}');
  providerStatus=upstream.status;
  if(!upstream.ok){const rule=upstream.status===413?'PROVIDER_REQUEST_SIZE':upstream.status===400||upstream.status===422?'PROVIDER_REQUEST_REJECTED':upstream.status===404?'PROVIDER_MODEL_UNAVAILABLE':upstream.status===401?'PROVIDER_AUTH':upstream.status===403?'PROVIDER_FORBIDDEN':upstream.status===429?'PROVIDER_RATE_LIMIT':'PROVIDER_UPSTREAM';const rawRetry=upstream.headers.get('Retry-After');
   const seconds=rawRetry!==null&&/^\d{1,5}(?:\.\d{1,20})?$/.test(rawRetry)?Math.min(3600,Math.max(1,Math.ceil(Number(rawRetry)))):null;
   const remainingRequests=upstream.headers.get('x-ratelimit-remaining-requests');
   const remainingTokens=upstream.headers.get('x-ratelimit-remaining-tokens');
   const safeCount=v=>v!==null&&/^\d{1,10}$/.test(v)?Number(v):null;
   const rateLimit=rule==='PROVIDER_RATE_LIMIT'?{
    ...(safeCount(remainingRequests)!==null?{remaining_requests:safeCount(remainingRequests)}:{}),
    ...(safeCount(remainingTokens)!==null?{remaining_tokens:safeCount(remainingTokens)}:{})
   }:{};
   if(rule==='PROVIDER_RATE_LIMIT'){
    Object.assign(rateLimit,await safeRateDiagnostic(upstream));
    console.error('staging_rate_limit',JSON.stringify({provider,step:step.step,model:activeModel,...rateLimit}));
   }
   let requestDiagnostic={};
   if(rule==='PROVIDER_REQUEST_REJECTED'&&provider==='gemini-openai'){
    // Google's 400 text names the schema or parameter it refused; it does not echo the prompt.
    const text=await upstream.text().catch(()=>'');
    let message='';try{const parsed=JSON.parse(text);message=(Array.isArray(parsed)?parsed[0]:parsed)?.error?.message||'';}catch{}
    console.error('staging_gemini_rejected',JSON.stringify({step:step.step,message:String(message).replace(/[^\x20-\x7e]/g,' ').slice(0,300)}));
   }else if(rule==='PROVIDER_REQUEST_REJECTED')requestDiagnostic=await safeRequestDiagnostic(upstream);
   if(rule==='PROVIDER_REQUEST_REJECTED')console.error('staging_request_rejected',JSON.stringify({provider,step:step.step,model:activeModel,...requestDiagnostic}));
   return respond(502,null,JSON.stringify({error:'provider_failed',rule,provider_status:providerStatus,...requestDiagnostic,...rateLimit,...(rule==='PROVIDER_RATE_LIMIT'&&seconds!==null?{retry_after_seconds:seconds}:{})}))}
  const result=await upstream.arrayBuffer();if(result.byteLength>262144)return respond(502,null,'{"error":"provider_response_too_large"}');
  if(provider==='groq'||provider==='gemini-openai'||provider==='cloudflare-review'){
   const decoded=new TextDecoder().decode(result).replace(/^\uFEFF/,'').trim();
   let parsed;try{parsed=JSON.parse(decoded)}catch{
    // Shape only (content type, length, first characters with letters masked), never the answer text.
    console.error('staging_invalid_json',JSON.stringify({step:step.step,model:activeModel,type:upstream.headers.get('content-type'),bytes:result.byteLength,head:decoded.slice(0,60).replace(/[A-Za-z0-9]/g,'x')}));
    return respond(502,null,'{"error":"provider_failed","rule":"PROVIDER_UPSTREAM","reason":"provider_invalid_json"}')}
   recordUsage(parsed?.usage);
   const choice=parsed?.choices?.[0];
   const reason=choice?.finish_reason&&choice.finish_reason!=='stop'?'provider_incomplete':choice?.message?.refusal?'provider_refusal':typeof choice?.message?.content!=='string'||!choice.message.content.trim()?'provider_empty_content':null;
   if(reason){
    console.error('staging_relay_output_failure',JSON.stringify({provider,step:step.step,model:activeModel,provider_status:providerStatus,reason,finish:String(choice?.finish_reason||'').slice(0,20),completion_tokens:parsed?.usage?.completion_tokens}));
    const evidenceTruncated=choice?.finish_reason==='length'&&['explanation_review','option_review'].includes(step.step);
    return respond(502,null,JSON.stringify({error:'provider_failed',rule:evidenceTruncated?'PROVIDER_OUTPUT_TRUNCATED':'PROVIDER_UPSTREAM',provider_status:providerStatus,reason}));
   }
   if(provider==='cloudflare-review'){
    if(fallbackCooldown){cooldowns.set(payload.model,Date.now()+fallbackCooldown);reviewerCooldowns.set(env,cooldowns);}
    return respond(200,null,JSON.stringify({choices:[{message:{content:choice.message.content}}]}));
   }
   return new Response(result,{status:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
  }
  let data;try{data=JSON.parse(new TextDecoder().decode(result))}catch{return respond(502,null,'{"error":"provider_failed","rule":"PROVIDER_UPSTREAM"}')}
  // Cloudflare Qwen 3.8 uses the OpenAI-compatible result.choices format.
  // Older Workers AI models use result.response. Do not forward reasoning or
  // partial/refused generations as a clinically reviewable question.
  const cloudflareResult=data?.result;
  recordUsage(cloudflareResult?.usage);
  const choice=Array.isArray(cloudflareResult?.choices)?cloudflareResult.choices[0]:null;
  const finish=choice?.finish_reason;
  const rawContent=provider==='gemini'
   ?data?.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('')
   :choice?choice.message?.content:cloudflareResult?.response;
  const content=typeof rawContent==='string'?rawContent:rawContent&&typeof rawContent==='object'&&!Array.isArray(rawContent)?JSON.stringify(rawContent):null;
  const failure=(reason)=>{
   console.error('staging_relay_output_failure',JSON.stringify({provider,step:step.step,model:activeModel,provider_status:providerStatus,reason}));
   return respond(502,null,JSON.stringify({error:'provider_failed',rule:'PROVIDER_UPSTREAM',provider_status:providerStatus,reason}));
  };
  if(provider==='cloudflare'&&data?.success===false)return failure('provider_envelope_failed');
  if(provider==='cloudflare'&&choice?.message?.refusal)return failure('provider_refusal');
  if(provider==='cloudflare'&&finish&&finish!=='stop')return failure('provider_incomplete');
  if(typeof content!=='string'||!content.trim())return failure('provider_empty_content');
  if(content.length>262144)return failure('provider_response_too_large');
  return respond(200,null,JSON.stringify({choices:[{message:{content}}]}));
 }catch(error){return relayFailure(error,activeProvider,typeof step?.step==='string'?step.step:'unknown')}
 finally{clearTimeout(timeout);console.log('staging_relay_timing',JSON.stringify({provider:activeProvider,step:step.step,model:activeModel,provider_status:providerStatus,elapsed_ms:Math.min(60000,Date.now()-started),item_id:itemId,usage}))}
}
export default {
 async fetch(request,env){
  const url=new URL(request.url),origin=request.headers.get('Origin');
  if(url.pathname==='/internal/groq-relay')return relayGroq(request,env);
  if(env.STAGING_ONLY!=='true'||env.SUPABASE_URL!==PROJECT||!env.SUPABASE_ANON_KEY||!env.REVIEWER_CONTAINER){
   console.error('staging_reviewer_failure',JSON.stringify({stage:'configuration',reason:'required_binding_unavailable'}));
   return respond(503,null,'{"error":"staging_not_configured"}');
  }
  if(origin!==ORIGIN||(!paths.has(url.pathname)&&!draftPath.test(url.pathname)&&!isBatchPath(url.pathname)))return respond(403,null,'{"error":"forbidden"}');
  if(isBatchPath(url.pathname)&&request.method==='OPTIONS')return batchRoute(request,env,null);
  const batch=isBatchPath(url.pathname);
  const acknowledgment=url.pathname==='/review/acknowledge';
  const approval=url.pathname==='/review/approve';
  if(approval&&env.STAGING_PAGE_APPROVAL_ENABLED!=='true')return respond(403,origin,'{"error":"approval_disabled"}');
  if(acknowledgment&&env.STAGING_ACKNOWLEDGMENT_ENABLED!=='true')return respond(403,origin,'{"error":"acknowledgment_disabled"}');
  const generation=url.pathname==='/generation/preflight';
  // The blueprint plan (goals step 12) passes the same planning-only safety checks.
  const lecturePlan=url.pathname==='/generation/lecture-plan'||url.pathname==='/generation/blueprint-plan';
  const lectureFile=url.pathname==='/generation/lecture-file-plan';
  // Screens questions written outside the tool (Claude in chat); never publishes.
  const screenExternal=url.pathname==='/generation/screen-external';
  const generateOne=url.pathname==='/generation/one';
  const providerCheck=url.pathname==='/generation/provider-check';
  const checkpointCheck=url.pathname==='/generation/checkpoint-readiness';
  const indexCheck=url.pathname==='/generation/index-readiness';
  const textbookList=url.pathname==='/generation/textbooks';
  const draftWrite=draftPath.test(url.pathname)&&(request.method==='POST'||(request.method==='OPTIONS'&&request.headers.get('Access-Control-Request-Method')==='POST'));
  const completeOptions=url.pathname.endsWith('/complete-options');
  const draftPostAllowed=url.pathname==='/generation/drafts'||url.pathname.endsWith('/review')||url.pathname.endsWith('/revisions')||completeOptions;
  const draftRead=draftPath.test(url.pathname)&&!url.pathname.endsWith('/review')&&!completeOptions;
    const allowedMethods=(acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal)?'POST':draftPath.test(url.pathname)?((url.pathname.endsWith('/review')||completeOptions)?'POST':draftPostAllowed?'GET, POST':'GET'):'GET';
  if(request.method==='OPTIONS'){
   const requestedHeaders=(request.headers.get('Access-Control-Request-Headers')||'').toLowerCase().replace(/\s/g,'');
   if(!allowedMethods.split(', ').includes(request.headers.get('Access-Control-Request-Method'))||
      !((acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)?['authorization,content-type','content-type,authorization'].includes(requestedHeaders):requestedHeaders==='authorization'))
    return respond(403,origin,'{"error":"forbidden_preflight"}');
   const response=respond(204,origin);
   response.headers.set('Access-Control-Allow-Methods',allowedMethods);
   response.headers.set('Access-Control-Allow-Headers',(acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)?'Authorization, Content-Type':'Authorization');
   response.headers.set('Access-Control-Max-Age','300');
   return response;
  }
  if(!batch&&!allowedMethods.split(', ').includes(request.method))return respond(405,origin,'{"error":"method_not_allowed"}');
  if((acknowledgment||approval||generation||draftRead||providerCheck||checkpointCheck||indexCheck||textbookList)&&url.search)return respond(400,origin,'{"error":"invalid_query"}');
  if((acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)&&Number(request.headers.get('Content-Length')||0)>(lectureFile?36*1024*1024:lecturePlan?16384:8192))return respond(413,origin,'{"error":"request_too_large"}');
  if((acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)&&(url.search||!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type')||'')))return respond(400,origin,'{"error":"invalid_request"}');
  if(url.search.length>2048||(!batch&&!acknowledgment&&!approval&&!generation&&!generateOne&&!lecturePlan&&!lectureFile&&!screenExternal&&!draftWrite&&request.headers.get('Content-Length'))||request.headers.get('Transfer-Encoding'))
   return respond(400,origin,'{"error":"invalid_request"}');
  const params=[...url.searchParams.keys()];
  if(!batch&&!acknowledgment&&!approval&&!generation&&!generateOne&&!lecturePlan&&!lectureFile&&!screenExternal&&!draftRead&&!draftWrite&&!providerCheck&&!checkpointCheck&&!indexCheck&&!textbookList&&(params.length!==(url.pathname==='/review/manifest'?1:2)||
     !params.includes('path')||(url.pathname==='/review/page.png'&&!params.includes('page'))||
     new Set(params).size!==params.length))return respond(400,origin,'{"error":"invalid_query"}');
  const token=request.headers.get('Authorization')||'';
  if(!/^Bearer [^\s]{1,8192}$/.test(token))return respond(401,origin,'{"error":"authentication_required"}');
  // Verify the staging identity before starting or contacting the private container.
  let identity;
  try{
   const auth=await fetch(PROJECT+'/auth/v1/user',{headers:{Authorization:token,apikey:env.SUPABASE_ANON_KEY},redirect:'manual'});
   // Cloudflare Workers does not support redirect:'error'; manual prevents credential forwarding.
   // Reject redirects explicitly without following them or exposing their Location header.
   if(auth.status>=300&&auth.status<400){
    console.error('staging_reviewer_auth_denied',JSON.stringify({stage:'supabase',category:'redirect',status:auth.status}));
    return respond(403,origin,'{"error":"forbidden"}');
   }
   if(!auth.ok){
    const body=await auth.clone().json().catch(()=>null);
    const rawCode=typeof body?.code==='string'?body.code:typeof body?.error_code==='string'?body.error_code:'';
    const allowedCodes=new Set(['invalid_credentials','bad_jwt','invalid_jwt','jwt_expired','session_not_found','session_expired','user_not_found','invalid_token','invalid_api_key','api_key_invalid']);
    const safeCode=allowedCodes.has(rawCode)?rawCode:'unclassified';
    // Supabase may use msg/message/error rather than a machine-readable code.
    // Classify internally, emitting only a static label; never emit the response.
    const detail=[body?.msg,body?.message,body?.error,body?.error_description]
      .filter(x=>typeof x==='string').join(' ').toLowerCase();
    const hint=/api.?key|apikey|invalid key|no api key/.test(detail)?'api_key':
      /signature|signing|verification key/.test(detail)?'signature':
      /expired|exp claim/.test(detail)?'expired':
      /revoked|session.*not.*found|session.*invalid/.test(detail)?'session':
      /invalid.*jwt|jwt.*invalid|bad jwt|malformed/.test(detail)?'jwt_invalid':
      /user.*not.*found|user.*deleted/.test(detail)?'user_missing':
      /authorization|bearer|token/.test(detail)?'credential_other':'unclassified';
    console.error('staging_reviewer_auth_denied',JSON.stringify({stage:'supabase',category:'identity_rejected',status:auth.status,code:safeCode,hint}));
    return respond(403,origin,'{"error":"forbidden"}');
   }
   identity=await auth.json();
  }catch(error){
   const type=error instanceof TypeError?'type_error':error?.name==='SyntaxError'?'invalid_json':error?.name==='AbortError'?'aborted':'other_exception';
   // Only log preapproved categories: exception messages can contain URLs or sensitive request data.
   const message=String(error?.message||'').toLowerCase();
   const cause=String(error?.cause?.message||'').toLowerCase();
   const category=/redirect/.test(message+' '+cause)?'redirect_rejected':
    /invalid.*header|header.*invalid/.test(message+' '+cause)?'header_rejected':
    /dns|resolve|lookup|name_not_resolved/.test(message+' '+cause)?'dns_failure':
    /tls|certificate|ssl/.test(message+' '+cause)?'tls_failure':
    /network|connection|connect|fetch failed/.test(message+' '+cause)?'connection_failure':
    'unclassified';
   console.error('staging_reviewer_failure',JSON.stringify({stage:'identity',reason:'supabase_request_failed',exception_type:type,failure_category:category}));
   return respond(503,origin,'{"error":"identity_unavailable"}');
  }
  if(!identity?.id||identity.is_anonymous===true)return respond(403,origin,'{"error":"forbidden"}');
  if(batch)return batchRoute(request,env,identity.id);
  // Application-side role and source ownership checks remain mandatory.
  let containerStage='binding';
  try{
   containerStage='startup';
   const container=await startReviewer(env);
   containerStage='upstream_request';
   let body;
   if(acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite){
    const reader=request.body?.getReader();
    if(!reader)return respond(400,origin,'{"error":"invalid_request"}');
    const chunks=[];let total=0;
    while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;
     if(total>((acknowledgment||approval)?8192:lectureFile?36*1024*1024:lecturePlan?16384:8192)){await reader.cancel();return respond(413,origin,'{"error":"request_too_large"}');}
     chunks.push(value);
    }
    const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if(approval){
     let data;try{data=JSON.parse(body)}catch{return respond(400,origin,'{"error":"invalid_request"}')}
     if(!data||Array.isArray(data)||typeof data!=='object'||Object.keys(data).sort().join(',')!=='classification,image_sha256,page,path,receipt,review_note,source_sha256'||
       !Number.isSafeInteger(data.page)||data.page<1||typeof data.path!=='string'||data.path.length>1024||
       !/^[a-f0-9]{64}$/.test(data.source_sha256)||!/^[a-f0-9]{64}$/.test(data.image_sha256)||
       typeof data.receipt!=='string'||data.receipt.length<40||data.receipt.length>4096||
       !['non_content_divider','content_reviewed'].includes(data.classification)||
       typeof data.review_note!=='string'||data.review_note.trim().length<8||data.review_note.length>1000)
      return respond(400,origin,'{"error":"invalid_request"}');
    }
    if(acknowledgment){
     let data;try{data=JSON.parse(body)}catch{return respond(400,origin,'{"error":"invalid_request"}')}
     if(!data||Array.isArray(data)||typeof data!=='object'||Object.keys(data).sort().join(',')!=='acknowledged,challenge,page,path'||
        data.acknowledged!==true||!Number.isSafeInteger(data.page)||data.page<1||
        typeof data.path!=='string'||data.path.length>1024||typeof data.challenge!=='string'||data.challenge.length>4096)
      return respond(400,origin,'{"error":"invalid_request"}');
    }
   }
   const upstream=await container.fetch(new Request('http://reviewer.internal'+url.pathname+url.search,{
    method:(acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)?'POST':'GET',headers:{Authorization:token,Origin:ORIGIN,...((acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)?{'Content-Type':'application/json'}:{})},...((acknowledgment||approval||generation||generateOne||lecturePlan||lectureFile||screenExternal||draftWrite)?{body}:{})
   }));
   containerStage='upstream_response';
   if(upstream.status===500 && (generation||generateOne||lecturePlan||lectureFile||screenExternal)){
    // Never log upstream response text: it could contain source excerpts or secrets.
    const contentType=(upstream.headers.get('Content-Type')||'').toLowerCase();
    const body=contentType.startsWith('application/json')?await upstream.clone().json().catch(()=>null):null;
    const allowedErrors=new Set(['generation_preflight_unavailable','generation_or_evidence_unavailable','reviewer_backend_unavailable','internal_server_error']);
    const allowedRules=new Set(['GENERATION_RUNTIME_ERROR','DEPENDENCY_UNAVAILABLE','UPSTREAM_CONNECTION','RUNTIME_IO','DATABASE_CONNECTION','DATABASE_TIMEOUT']);
    console.error('staging_reviewer_failure',JSON.stringify({stage:'backend',reason:'upstream_500',route:generation?'preflight':'generate_one',content_type:contentType.startsWith('application/json')?'json':'non_json',error:allowedErrors.has(body?.error)?body.error:'UNCLASSIFIED',rule:allowedRules.has(body?.rule)?body.rule:'UNCLASSIFIED'}));
   }
   if(upstream.status===503){
    const body=await upstream.clone().json().catch(()=>null);
    const allowed=new Set(['configuration','database','dependency','backend']);
    const category=body?.error==='reviewer_backend_unavailable'&&allowed.has(body?.stage)?body.stage:'unclassified';
    const rules=new Set(['STAGING_ONLY','MISSING_BINDING','PROJECT_URL','SIGNING_SECRET_LENGTH','DATABASE_URL_PARSE','DATABASE_SCHEME','DATABASE_HOST','DATABASE_CREDENTIAL_FORMAT','DATABASE_PROJECT_HOST','DATABASE_USERNAME','DATABASE_PATH','DATABASE_OPTIONS','MISSING_STAGING_DATABASE_URL','MISSING_STAGING_R2_ACCOUNT_ID','MISSING_STAGING_R2_ACCESS_KEY_ID','MISSING_STAGING_R2_SECRET_ACCESS_KEY','MISSING_SUPABASE_URL','MISSING_SUPABASE_ANON_KEY','MISSING_STAGING_RECEIPT_SIGNING_SECRET','DATABASE_PASSWORD_REJECTED','DATABASE_ROLE_OR_NAME','DATABASE_PERMISSION','DATABASE_CONNECTION','DATABASE_NETWORK_OR_TLS','DATABASE_OTHER','DATABASE_CAPACITY','DATABASE_NETWORK_UNREACHABLE','DATABASE_DNS','DATABASE_TIMEOUT','DATABASE_TLS','DATABASE_CONNECTION_REFUSED','DATABASE_ACCESS_POLICY']);
    const generationRules=new Set(['UPSTREAM_CONNECTION','UPSTREAM_HTTP','DEPENDENCY_UNAVAILABLE','RUNTIME_IO','GENERATION_RUNTIME_ERROR','PROVIDER_TRANSPORT','PROVIDER_RESPONSE','PROVIDER_AUTH','PROVIDER_FORBIDDEN','PROVIDER_RATE_LIMIT','PROVIDER_REQUEST_REJECTED','PROVIDER_UPSTREAM','PROVIDER_HTTP_OTHER','PROVIDER_TIMEOUT','PROVIDER_NETWORK','PROVIDER_INVALID_JSON','PROVIDER_MODEL_UNAVAILABLE','PROVIDER_REDIRECT','PROVIDER_ENDPOINT','PROVIDER_REQUEST','PROVIDER_REQUEST_SIZE','PROVIDER_RESPONSE_SIZE','RELAY_AUTH','RELAY_HTTP','RELAY_UNAVAILABLE','RELAY_NETWORK','RELAY_DISABLED','RELAY_UPSTREAM','RELAY_PAYLOAD','RELAY_METHOD','RELAY_SIZE','RELAY_EDGE_403',...([400,401,403,404,405,413,429,500,502,503,504,0].map(n=>'RELAY_HTTP_'+n))]);
    const safeErrors=new Set(['generation_preflight_unavailable','reviewer_backend_unavailable','staging_not_configured','provider_check_unavailable']);
    const error=safeErrors.has(body?.error)?body.error:'UNCLASSIFIED';
    const rule=body?.error==='generation_preflight_unavailable'&&generationRules.has(body?.rule)?body.rule:['configuration','database'].includes(category)&&rules.has(body?.rule)?body.rule:'NONE';
    console.error('staging_reviewer_failure',JSON.stringify({stage:'backend',reason:'upstream_503',category,error,rule}));
   }
   if(upstream.status===503){
    const body=await upstream.clone().json().catch(()=>null);
    if(body?.error==='trusted_review_unavailable'){
     const allowed=new Set(['STORAGE_UNKNOWN','STORAGE_MISSING_SOURCE_OR_QUEUE','STORAGE_CREDENTIALS_OR_PERMISSION','STORAGE_RATE_LIMIT','STORAGE_PROVIDER_ERROR','STORAGE_CONNECTION','STORAGE_DEPENDENCY']);
     const rule=allowed.has(body?.rule)?body.rule:'NONE';
     console.error('staging_reviewer_failure',JSON.stringify({stage:'storage',reason:'trusted_manifest_unavailable',rule}));
    }
   }
   if(upstream.status===409){
    const conflict=await upstream.clone().json().catch(()=>null);
    const category=typeof conflict?.error==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(conflict.error)?conflict.error:'unclassified';
    // Log only fixed diagnostic codes emitted by the trusted reviewer; never log source paths or raw upstream data.
    const manifestRules=new Set(['ATTESTATION_MISMATCH','QUEUE_FINGERPRINT_MISMATCH','QUEUE_SOURCE_MISMATCH','QUEUE_PAGE_INVALID','SOURCE_CHANGED','MANIFEST_IDENTITY_MISMATCH','PAGE_OUT_OF_RANGE','PAGE_INTEGRITY_MISMATCH','SOURCE_MISSING','ATTESTATION_MISSING','QUEUE_MISSING','ATTESTATION_SIZE_INVALID','ATTESTATION_JSON_INVALID','QUEUE_SIZE_INVALID','QUEUE_JSON_INVALID','OWNER_SCOPED_KEY_INVALID','STAGING_BUCKET_INVALID','SOURCE_SIZE_LIMIT_EXCEEDED','SOURCE_VERIFICATION_UNKNOWN']);
    const rule=conflict?.error==='source_or_page_verification_failed'&&manifestRules.has(conflict?.rule)?conflict.rule:'NONE';
    console.error('staging_reviewer_failure',JSON.stringify({stage:'manifest',reason:'upstream_409',category,rule}));
   }
   const headers=new Headers(common);
   headers.set('Access-Control-Allow-Origin',ORIGIN);headers.set('Vary','Origin');
   headers.set('Access-Control-Expose-Headers','X-Review-Approval-Enabled, X-Verified-Source-SHA256, X-Page-Image-SHA256, X-Page-Delivery-Challenge');
   for(const name of ['Content-Type','X-Verified-Source-SHA256','X-Page-Image-SHA256']){
    const value=upstream.headers.get(name);if(value)headers.set(name,value);
   }
   // A challenge is visible only with a successfully verified page response.
   // Never copy it from errors, manifests, generation responses, or acknowledgments.
   if(!approval&&!generation&&!generateOne&&!lecturePlan&&!lectureFile&&!screenExternal&&!draftRead&&!draftWrite&&!providerCheck&&!checkpointCheck&&!indexCheck&&!textbookList&&upstream.headers.get('X-Review-Approval-Enabled')!=='false')return respond(502,origin,'{"error":"unsafe_upstream"}');
   if(upstream.ok&&indexCheck){
    const data=await upstream.clone().json().catch(()=>null);
    const counts=['expected_count','indexed_count','missing_count','unexpected_count','stale_count'];
    const keys=['ready','inventory_digest',...counts];
    if(!(upstream.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json')||
       !data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).length!==keys.length||
       Object.keys(data).some(k=>!keys.includes(k))||typeof data.ready!=='boolean'||
       typeof data.inventory_digest!=='string'||!/^[a-f0-9]{64}$/.test(data.inventory_digest)||
       counts.some(k=>!Number.isSafeInteger(data[k])||data[k]<0||data[k]>10000)||data.expected_count<1||
       data.missing_count+data.stale_count>data.expected_count||data.unexpected_count>data.indexed_count||
       data.expected_count+data.unexpected_count!==data.indexed_count+data.missing_count||
       data.ready!==(data.missing_count===0&&data.unexpected_count===0&&data.stale_count===0&&data.expected_count===data.indexed_count))
     return respond(502,origin,'{"error":"unsafe_index_readiness_response"}');
   }
   if(upstream.ok&&checkpointCheck){
    const data=await upstream.clone().json().catch(()=>null);
    const allowed=['ready','check','generation_performed','database_writes'];
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||data?.ready!==true||
       data?.check!=='checkpoint_database_readiness'||data?.generation_performed!==false||data?.database_writes!==false||
       Object.keys(data).some(k=>!allowed.includes(k)))return respond(502,origin,'{"error":"unsafe_checkpoint_response"}');
   }
   if(upstream.ok&&screenExternal){
    const data=await upstream.clone().json().catch(()=>null);
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||!data||data.published!==false||!Array.isArray(data.screened))return respond(502,origin,'{"error":"unsafe_screening_response"}');
   }
   if(upstream.ok&&lectureFile){
    const data=await upstream.clone().json().catch(()=>null);
    const extraction=data?.file_extraction;
    const held=data?.held_reason==='visual_review_required';
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||
       !data||!Array.isArray(data.jobs)||!Number.isSafeInteger(data.count)||
       data.count!==data.jobs.length||data.auto_generate!==false||
       data.auto_publish!==false||data.database_writes!==false||
       !extraction||!['pdf','pptx'].includes(extraction.format)||
       !Number.isSafeInteger(extraction.page_count)||extraction.page_count<1||
       !Array.isArray(extraction.review_pages)||
       (held&&(data.count!==0||data.jobs.length!==0||extraction.requires_visual_review!==true))||
       (!held&&data.paid_calls_requested!==false)||
       data.jobs.some(job=>job?.path!=='/generation/preflight'||!job.body||
         typeof job.body!=='object'||'execute' in job.body||
         'confirm_paid_calls' in job.body)){
      return respond(502,origin,'{"error":"unsafe_lecture_file_plan"}');
    }
   }
   if(upstream.ok&&lecturePlan){
    const data=await upstream.clone().json().catch(()=>null);
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||
       !data||!Array.isArray(data.jobs)||!Number.isSafeInteger(data.count)||
       data.count!==data.jobs.length||data.auto_generate!==false||
       data.auto_publish!==false||data.database_writes!==false||
       data.paid_calls_requested!==false||
       data.jobs.some(job=>job?.path!=='/generation/preflight'||!job.body||
         typeof job.body!=='object'||'execute' in job.body||
         'confirm_paid_calls' in job.body)){
      return respond(502,origin,'{"error":"unsafe_lecture_plan"}');
    }
   }
   if(upstream.ok&&generation){
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json'))return respond(502,origin,'{"error":"invalid_preflight_type"}');
    const data=await upstream.clone().json().catch(()=>null);
    if(data?.dry_run!==true||data?.can_publish!==false||data?.database_writes!==false||!Number.isSafeInteger(data?.passage_count))return respond(502,origin,'{"error":"unsafe_preflight"}');
   }
   if(upstream.ok&&generateOne){
    const data=await upstream.clone().json().catch(()=>null);
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||data?.dry_run!==false||data?.can_publish!==false||data?.database_writes!==false||data?.requires_human_review!==true||!data?.item||typeof data.item!=='object')return respond(502,origin,'{"error":"unsafe_generation_response"}');
   }
   if(upstream.ok&&draftRead&&!draftWrite){
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json'))return respond(502,origin,'{"error":"invalid_draft_type"}');
    const data=await upstream.clone().json().catch(()=>null);
    if(!data||typeof data!=='object'||data.published!==false&&!(Array.isArray(data.drafts)&&data.drafts.every(x=>x&&typeof x==='object'&&typeof x.draft_id==='string')))return respond(502,origin,'{"error":"unsafe_draft_response"}');
   }
   if(upstream.ok&&completeOptions){
    const data=await upstream.clone().json().catch(()=>null);
    if(!data||data.published!==false||data.can_publish!==false||data.question_modified!==false||data.generation_performed!==false||data.rewrite_performed!==false||(data.clinical_review_required!==true&&!(data.clinical_review_required===false&&data.draft_status==='approved_for_bank'&&data.automated_checks_passed===true))||data.database_writes!==true||typeof data.paid_review_performed!=='boolean'||typeof data.automated_checks_passed!=='boolean'||!['pass','pending'].includes(data.option_review_status)||(data.automated_checks_passed&&data.option_review_status!=='pass'))return respond(502,origin,'{"error":"unsafe_option_review_response"}');
   }
   if(upstream.ok&&draftWrite){
    const data=await upstream.clone().json().catch(()=>null);
    if(!(upstream.headers.get('Content-Type')||'').startsWith('application/json')||!data||typeof data!=='object'||data.published===true||typeof data.draft_id!=='string'||!data.draft_id) return respond(502,origin,'{"error":"unsafe_draft_write"}');
   }
   if(upstream.ok&&!acknowledgment&&!approval&&!generation&&!generateOne&&!lecturePlan&&!lectureFile&&!screenExternal&&!draftRead&&!draftWrite&&!providerCheck&&!checkpointCheck&&!indexCheck&&!textbookList){
    const digest=upstream.headers.get('X-Verified-Source-SHA256')||'';
    const type=(upstream.headers.get('Content-Type')||'').toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(digest))return respond(502,origin,'{"error":"missing_source_integrity"}');
    if(url.pathname==='/review/page.png'){
      if(!type.startsWith('image/png')||!/^[a-f0-9]{64}$/.test(upstream.headers.get('X-Page-Image-SHA256')||'')||!/^[A-Za-z0-9_-]{20,4096}\.[A-Za-z0-9_-]{40,128}$/.test(upstream.headers.get('X-Page-Delivery-Challenge')||''))
       return respond(502,origin,'{"error":"invalid_page_integrity"}');
    }else{
     if(!type.startsWith('application/json'))return respond(502,origin,'{"error":"invalid_manifest_type"}');
     let manifest;
     try{manifest=await upstream.clone().json()}catch{return respond(502,origin,'{"error":"invalid_manifest"}');}
     if(manifest?.source_sha256!==digest||
        !Number.isSafeInteger(manifest?.pdf_page_count)||manifest.pdf_page_count<1||
        manifest.approval_enabled!==false)
      return respond(502,origin,'{"error":"manifest_integrity_mismatch"}');
    }
   }
   if(upstream.ok&&url.pathname==='/review/page.png')
    headers.set('X-Page-Delivery-Challenge',upstream.headers.get('X-Page-Delivery-Challenge'));
   if(approval){
    if(upstream.ok){
     const data=await upstream.clone().json().catch(()=>null);
     if(!(upstream.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json')||
       !data||Object.keys(data).sort().join(',')!=='approved,ok'||data.approved!==true||data.ok!==true)
      return respond(502,origin,'{"error":"unsafe_approval_response"}');
    }else if(![400,401,403,409,413,415,503].includes(upstream.status))return respond(502,origin,'{"error":"unsafe_approval_status"}');
   }
   if(acknowledgment){
    if(upstream.ok){
     const data=await upstream.clone().json().catch(()=>null);
     if(!(upstream.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json')||
        !data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).sort().join(',')!=='approved,receipt'||
        data.approved!==false||typeof data.receipt!=='string'||data.receipt.length<40||data.receipt.length>4096)
      return respond(502,origin,'{"error":"unsafe_acknowledgment_response"}');
    }else if(![400,401,403,409,413,415,503].includes(upstream.status))return respond(502,origin,'{"error":"unsafe_acknowledgment_status"}');
   }
   if(providerCheck){
    // The private reviewer performs its normal authorization check first. Only then
    // probe provider metadata endpoints; never call an inference/generation endpoint.
    const containerResult=upstream.ok?await upstream.clone().json().catch(()=>null):null;
    const unavailable=upstream.status===503?await upstream.clone().json().catch(()=>null):null;
    if(upstream.ok&&(containerResult?.check!=='groq_models_via_signed_relay'||!Number.isInteger(containerResult.provider_status)))
     return respond(502,origin,'{"error":"invalid_provider_check"}');
    if(!upstream.ok&&!(upstream.status===503&&unavailable?.error==='provider_check_unavailable'))
     return new Response(upstream.body,{status:upstream.status,headers});
    const probe=async(name,endpoint,headers)=>{
     if(!headers)return {provider:name,state:'NOT_CONFIGURED',generation_performed:false};
     try{
      const response=await fetch(endpoint,{method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(8000)});
      const status=response.status;await response.body?.cancel();
      return {provider:name,state:status===200?'OK':status===401?'AUTH':status===403?'FORBIDDEN':status===404?'NOT_FOUND':status===429?'RATE_LIMIT':status>=300&&status<400?'REDIRECT':'OTHER',generation_performed:false};
     }catch{return {provider:name,state:'NETWORK',generation_performed:false}}
    };
    const providers=await Promise.all([
     probe('groq','https://api.groq.com/openai/v1/models',env.AI_PROVIDER_API_KEY?{Authorization:'Bearer '+env.AI_PROVIDER_API_KEY}:null),
     (env.AI_HYBRID_ENABLED==='true'||env.AI_AUTHORING_PROVIDER==='cloudflare')?probe('cloudflare','https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(env.AI_CLOUDFLARE_ACCOUNT_ID||'')+'/ai/models/search',env.AI_CLOUDFLARE_API_TOKEN&&env.AI_CLOUDFLARE_ACCOUNT_ID?{Authorization:'Bearer '+env.AI_CLOUDFLARE_API_TOKEN}:null):Promise.resolve({provider:'cloudflare',state:'DISABLED',generation_performed:false})
    ]);
    const relayRules=new Set(['CONFIGURATION','RELAY_EDGE_403','RELAY_EDGE_WAF_1020','RELAY_EDGE_CLOUDFLARE','RELAY_EDGE_ACCESS_DENIED','RELAY_NETWORK',...([0,400,401,403,404,405,413,429,500,502,503,504].map(n=>'RELAY_HTTP_'+n))]);
    const relayRule=relayRules.has(unavailable?.rule)?unavailable.rule:'UNCLASSIFIED';
    const relayOK=upstream.ok&&containerResult.provider_status===200;
    return respond(200,origin,JSON.stringify({check:'hybrid_provider_readiness',generation_performed:false,providers,container_relay:relayOK?'OK':'UNAVAILABLE',container_relay_rule:relayOK?'OK':upstream.ok?'PROVIDER_'+containerResult.provider_status:relayRule,metadata_ready:relayOK&&providers.every(provider=>provider.state==='OK'||provider.state==='DISABLED'),generation_ready:false}));
   }
   return new Response(upstream.body,{status:upstream.status,headers});
  }catch(error){
   if(error?.message==='staging_not_configured')return respond(503,origin,'{"error":"staging_not_configured"}');
   // Container runtime exceptions may contain sensitive details. Only emit fixed categories.
   const detail=String(error?.message||'').toLowerCase();
   const category=/no container instance.*provided|no container instance.*available|cannot.*provide.*container instance/.test(detail)?'instance_allocation_unavailable':
    /port|listen|connection refused/.test(detail)?'port_unavailable':
    /image|pull|registry/.test(detail)?'image_unavailable':
    /limit|quota|capacity|resource/.test(detail)?'capacity':
    /timeout|timed out/.test(detail)?'timeout':
    /secret|env|variable/.test(detail)?'environment':
    /not found|missing/.test(detail)?'missing_resource':
    /not running|stopped|crash|exit/.test(detail)?'process_exit':'unclassified';
   console.error('staging_reviewer_failure',JSON.stringify({stage:'container',reason:'startup_or_upstream_failed',substage:containerStage,category}));
   return respond(503,origin,'{"error":"reviewer_unavailable"}');
  }
 }
};

