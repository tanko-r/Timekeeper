import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { buildBriefRequest, getMatterBrief, validateBrief } from '../server/lib/matterBriefs.js';
import { cleanMatterNarrative } from '../server/lib/matterHistory.js';
const output=process.argv[2],matterId=Number(process.argv[3]);if(!output||!Number.isSafeInteger(matterId)||matterId<1)throw Error('Usage: node scripts/verify-qwen-runtime.mjs OUTPUT.json MATTER_ID');
const db=new Database('data/timekeeper.db',{readonly:true});
const ai=JSON.parse(db.prepare("SELECT value FROM settings WHERE key='ai'").get().value);
const matter=db.prepare('SELECT m.id,m.cm_number,m.short_name,c.name AS client_name FROM matters m LEFT JOIN clients c ON c.id=m.client_id WHERE m.id=?').get(matterId);
const sources=db.prepare("SELECT id,date,narrative FROM entries WHERE cm_id=? AND status='finalized' AND billable=1 AND deleted_at IS NULL AND date<='2026-11-19' AND trim(narrative)!='' ORDER BY date,id").all(matter.id).map(r=>({...r,narrative:cleanMatterNarrative(r.narrative)})).filter(r=>r.narrative);
let batch=[],chars=0;for(const row of sources){const n=JSON.stringify(row).length;if(chars+n>6000&&batch.length){batch=[];chars=0;}batch.push(row);chars+=n;}
const request=buildBriefRequest({matter,throughDate:'2026-11-19',previous:getMatterBrief(db,matter.id)?.brief||null,newSources:batch,sources},{model:ai.model});
const started=performance.now();
const r=await fetch(ai.url+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(240000)});
if(!r.ok)throw Error('Local model HTTP '+r.status);
const d=await r.json();let validation;
try{validateBrief(JSON.parse(d.message.content),sources);validation='passed';}catch(e){validation=e.message;}
const result={model:ai.model,context:request.options.num_ctx,batch:request.options.num_batch,wall_seconds:(performance.now()-started)/1000,prompt_tokens:d.prompt_eval_count,output_tokens:d.eval_count,prefill_tok_s:d.prompt_eval_count/(d.prompt_eval_duration/1e9),decode_tok_s:d.eval_count/(d.eval_duration/1e9),done_reason:d.done_reason,validation};
writeFileSync(output,JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result,null,2));db.close();
if(validation!=='passed'||d.done_reason==='length')process.exitCode=1;
