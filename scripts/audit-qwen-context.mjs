// Read-only prompt sizing; text is sent only to the supplied local tokenizer.
import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { buildNarrateMessages, buildVoiceContext, matterAiContext, systemPrompt } from '../server/routes/ai.js';
import { buildBriefRequest, getMatterBrief } from '../server/lib/matterBriefs.js';
import { cleanMatterNarrative } from '../server/lib/matterHistory.js';
const endpoint=process.argv[2],output=process.argv[3];
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)||!output)throw Error('Usage: node scripts/audit-qwen-context.mjs http://127.0.0.1:PORT OUTPUT.json');
const db=new Database('data/timekeeper.db',{readonly:true});
const cfg=JSON.parse(db.prepare("SELECT value FROM settings WHERE key='ai'").get().value);
const entries=db.prepare("SELECT id,cm_id,date,narrative,ai_brief FROM entries WHERE deleted_at IS NULL AND status='finalized' AND trim(narrative)!=''").all();
const codes=db.prepare('SELECT name FROM task_codes WHERE active=1 ORDER BY sort_order,id').all().map(r=>r.name);
const candidates=[];
for(const e of entries){
 const brief=e.ai_brief||e.narrative,context=matterAiContext(db,e.cm_id,'2026-11-19',brief),voice=buildVoiceContext(db,{cmId:e.cm_id,brief,seedPairs:cfg.seedPairs});
 const messages=buildNarrateMessages({model:cfg.model,instructions:cfg.systemPrompt,brief,context,voice,totalHours:1});
 candidates.push({kind:'narrative',entry_id:e.id,messages,output_allowance:2048});
 candidates.push({kind:'split',entry_id:e.id,messages:[{role:'system',content:systemPrompt(codes,cfg.systemPrompt,voice,{model:cfg.model})},...voice.turns,{role:'user',content:[context,'Work done: '+brief].filter(Boolean).join('\n\n')}],output_allowance:3200});
}
const briefCandidates=[];
for(const matter of db.prepare('SELECT m.id,m.cm_number,m.short_name,c.name AS client_name FROM matters m LEFT JOIN clients c ON c.id=m.client_id').all()){
 const rows=db.prepare("SELECT id,date,narrative FROM entries WHERE cm_id=? AND status='finalized' AND billable=1 AND deleted_at IS NULL AND date<='2026-11-19' AND trim(narrative)!='' ORDER BY date,id").all(matter.id).map(r=>({...r,narrative:cleanMatterNarrative(r.narrative)})).filter(r=>r.narrative);
 if(!rows.length)continue;
 const groups=[];let group=[],chars=0;
 for(const row of rows){let n=JSON.stringify(row).length;if(chars+n>6000&&group.length){groups.push(group);group=[];chars=0;}group.push(row);chars+=n;}if(group.length)groups.push(group);
 const previous=getMatterBrief(db,matter.id)?.brief||null;let seen=[];
 for(const [i,batch] of groups.entries()){
  seen.push(...batch);
  const input={matter,throughDate:'2026-11-19',previous:i?previous:null,newSources:batch,sources:seen};
  const payload=buildBriefRequest(input,{model:cfg.model});
  briefCandidates.push({kind:'matter_brief',matter_id:matter.id,chunk:i+1,chunks:groups.length,messages:payload.messages,output_allowance:3200});
  if(previous){const retry=buildBriefRequest({...input,rejected:previous,feedback:{instruction:'Correct source citations and preserve supported claims.',violations:Array.from({length:16},()=>({claim:'A supported participant and document must cite the directly relevant records.',eligible_entry_ids:seen.slice(-6).map(r=>r.id)}))}},{model:cfg.model});briefCandidates.push({kind:'matter_brief_retry',matter_id:matter.id,chunk:i+1,chunks:groups.length,messages:retry.messages,output_allowance:3200});}
 }
}
const size=x=>JSON.stringify(x.messages).length;
// Exact counts for every brief chunk/retry and the largest narrative/split prompts.
const selected=[...['narrative','split'].flatMap(kind=>candidates.filter(x=>x.kind===kind).sort((a,b)=>size(b)-size(a)).slice(0,32)),...briefCandidates];
async function post(path,body){const r=await fetch(endpoint+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error(path+': '+r.status);return r.json();}
let index=0;const measured=[];
await Promise.all(Array.from({length:4},async()=>{while(index<selected.length){const x=selected[index++];const {prompt}=await post('/apply-template',{messages:x.messages,chat_template_kwargs:{enable_thinking:false}});const {tokens}=await post('/tokenize',{content:prompt,add_special:false});const {messages,...meta}=x;measured.push({...meta,prompt_characters:prompt.length,prompt_tokens:tokens.length,total_budget:tokens.length+x.output_allowance});}}));
const summary={generated_at:new Date().toISOString(),entries:entries.length,narrative_candidates:candidates.length,exact_measured:selected.length,method:'Exact target GGUF chat-template/tokenizer; narrative/split top 32 by serialized characters; every historical matter chunk, plus conservative retries using existing summaries. Existing summaries reused to model later chunks; this is a sizing audit, not regenerated summaries.',kinds:{}};
for(const kind of new Set(measured.map(x=>x.kind))){const xs=measured.filter(x=>x.kind===kind).sort((a,b)=>b.total_budget-a.total_budget);summary.kinds[kind]={count:xs.length,max_prompt_tokens:Math.max(...xs.map(x=>x.prompt_tokens)),max_prompt_plus_output:xs[0].total_budget,max:xs[0]};}
summary.measurements=measured.sort((a,b)=>b.total_budget-a.total_budget);writeFileSync(output,JSON.stringify(summary,null,2),{mode:0o600});console.log(JSON.stringify({...summary,measurements:undefined},null,2));db.close();
