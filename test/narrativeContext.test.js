import test from 'node:test';
import assert from 'node:assert/strict';
import { relevantMatterContext } from '../server/lib/narrativeContext.js';
import { buildNarrateMessages } from '../server/routes/ai.js';

test('LFM3 rewrites exclude unrelated demonstrations even when callers supply them',()=>{
 const messages=buildNarrateMessages({model:'lfm3:1.7b',mode:'longer',narrative:'Review tax research.',voice:{prompt:'UNRELATED EXCERPT',turns:[{role:'assistant',content:'UNRELATED PAIR'}]},rewriteShotsOverride:{longer:[{before:'UNRELATED BEFORE',after:'UNRELATED AFTER'}]}});
 assert.equal(messages.length,2);
 assert.doesNotMatch(JSON.stringify(messages),/UNRELATED/);
});
test('specific subject match does not bring adjacent unrelated history clauses',()=>{
 const db={prepare(sql){return sql.includes('FROM matters')?{get:()=>({cm_number:'1',short_name:'General'})}:{all:()=>[{id:1,date:'2026-11-20',narrative:'Review DMV research; coordinate Security MOU closing.'},{id:2,date:'2026-11-21',narrative:'Review unrelated lease.'}]};}};
 const text=relevantMatterContext(db,1,'2026-11-23','Review DMV research and message team.');
 assert.match(text,/Matter: 1/);
 assert.doesNotMatch(text,/DMV research/);
 assert.doesNotMatch(text,/Security|MOU|unrelated lease/);
});
