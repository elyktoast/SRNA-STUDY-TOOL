/* Readable rationale view for Study Studio.
   Turns the four-part explanation (core concept, why the answer wins, trap, other choices)
   into labelled sections, ties each wrong-choice reason to its displayed letter, and lists
   every source on its own line. Explanations without those headings show as paragraphs. */
(()=>{'use strict';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const HEADS=[
  ['core',/(?:^|\n)\s*(?:The )?Core Concept:\s*/i],
  ['why',/(?:^|\n)\s*Why the Correct Answer Wins:\s*/i],
  ['trap',/(?:^|\n)\s*(?:The )?Trap(?: Identified)?:\s*/i],
  ['others',/(?:^|\n)\s*Why the Other Choices Are Wrong:\s*/i]
];
function parse(text){
  const t=String(text||'').replace(/\r\n?/g,'\n');
  const found=HEADS.map(([key,re])=>{const m=re.exec(t);return m?{key,start:m.index,body:m.index+m[0].length}:null}).filter(Boolean).sort((a,b)=>a.start-b.start);
  if(!found.length)return null;
  const out={lead:t.slice(0,found[0].start).trim()};
  found.forEach((f,i)=>{out[f.key]=t.slice(f.body,i+1<found.length?found[i+1].start:t.length).trim()});
  return out;
}
function otherReasons(block,opts){
  const lines=String(block||'').split('\n').map(l=>l.replace(/^\s*[-•]\s*/,'').trim()).filter(Boolean);
  return lines.map(line=>{
    const lower=line.toLowerCase();
    let index=opts.findIndex(o=>lower.startsWith(String(o).toLowerCase()+':'));
    if(index>=0)return{index,reason:line.slice(String(opts[index]).length+1).trim()};
    const cut=line.indexOf(': ');
    const name=cut>0?line.slice(0,cut).trim().toLowerCase():'';
    index=opts.findIndex(o=>String(o).trim().toLowerCase()===name);
    return{index,reason:index>=0?line.slice(cut+2).trim():line};
  });
}
function sources(q){
  const list=[];
  for(const s of String(q.src||'').split(/;\s+(?=[A-Z])/))if(s.trim())list.push(s.trim());
  return{list,also:Array.isArray(q.also)?q.also.filter(Boolean).map(String):[]};
}
function render(q,{ok=false,selected=[],clarify=s=>s,citations=true}={}){
  const opts=Array.isArray(q.opts)?q.opts:[],ans=Array.isArray(q.ans)?q.ans:[];
  const order=(typeof window!=='undefined'&&window.MBUAnswerOrder?.order?.(q.uid,opts.length,ans))||opts.map((_,i)=>i);
  const letter=i=>{const d=order.indexOf(i);return d>=0?String.fromCharCode(65+d):'?'};
  const letters=a=>a.map(letter).sort().join(', ');
  const txt=s=>esc(clarify(String(s||'')));
  const picked=[...selected].map(Number).filter(i=>!ans.includes(i));
  let html='<div class="rx">';
  const lettered=!q.matching&&opts.length>0&&ans.length>0;
  html+=ok?'<p class="rx-verdict rx-ok"><b>Correct.</b></p>'
    :`<p class="rx-verdict rx-miss"><b>Incorrect.</b>${lettered?` ${picked.length?`You chose ${letters(picked)}. `:''}The answer is ${letters(ans)}.`:''}</p>`;
  const parts=lettered?parse(q.exp):null;
  const sec=(cls,head,body)=>`<section class="rx-sec ${cls}"><h4 class="rx-h">${head}</h4>${body}</section>`;
  if(parts){
    if(parts.lead)html+=`<p class="rx-p">${txt(parts.lead)}</p>`;
    if(parts.core)html+=sec('rx-core','Key concept',`<p class="rx-p">${txt(parts.core)}</p>`);
    if(parts.why)html+=sec('rx-why',`Why ${letters(ans)} ${ans.length>1?'are':'is'} correct`,`<p class="rx-p">${txt(parts.why)}</p>`);
    if(parts.trap)html+=sec('rx-trap','Common trap',`<p class="rx-p">${txt(parts.trap)}</p>`);
    if(parts.others){
      const items=otherReasons(parts.others,opts).sort((a,b)=>letter(a.index).localeCompare(letter(b.index)));
      html+=sec('rx-others','Why the other choices are wrong','<ul class="rx-list">'+items.map(it=>it.index>=0
        ?`<li><span class="rx-l">${letter(it.index)}</span><div><b>${txt(opts[it.index])}</b> <span>${txt(it.reason)}</span></div></li>`
        :`<li><span class="rx-l"></span><div>${txt(it.reason)}</div></li>`).join('')+'</ul>');
    }
  }else{
    html+=String(q.exp||'').split(/\n{2,}/).filter(p=>p.trim()).map(p=>`<p class="rx-p">${txt(p.trim())}</p>`).join('');
  }
  // Study Studio keeps the main citation in its own line (#fbCitation); then only
  // the additional supporting books are listed here.
  const src=sources(q);if(!citations)src.list=[];
  if(src.list.length||src.also.length){
    html+=sec('rx-src',src.list.length+src.also.length>1?'Sources':'Source',
      '<ol class="rx-cite">'+src.list.map(s=>`<li>${esc(s)}</li>`).join('')
      +src.also.map(s=>`<li><span class="rx-also">Also supports the answer:</span> ${esc(s)}</li>`).join('')+'</ol>');
  }
  return html+'</div>';
}
const api={parse,otherReasons,render};
if(typeof window!=='undefined')window.MBURationale=api;
if(typeof module==='object'&&module.exports)module.exports=api;
})();
