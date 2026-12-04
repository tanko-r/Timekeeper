import { usesLeanContext, LEAN_CONTEXT_RULE, relevantMatterContext } from '../lib/narrativeContext.js';
import { briefPromptContext } from '../lib/matterBriefs.js';
import { isAcceleratedQwen, localInferenceOptions } from '../lib/localInference.js';
import { matterHistory } from '../lib/matterHistory.js';
import { reviewedNarrative, reviewedTaskCode, reviewedFragments } from '../lib/reviewedNarrative.js';
import { isNarrativeModel, narrativeInstructions, calibratedMessages } from '../lib/narrativeProfile.js';
import { Router } from 'express';
import { getSetting } from '../db.js';
import { allocateTenths } from '../lib/allocate.js';
import { todayLocal } from '../lib/dates.js';
import { containsTimeAmounts, stripTimeAmounts } from '../lib/timeAmounts.js';
import { pickExemplars, pickPairs } from '../lib/exemplars.js';

// Local-LLM narrative assist via Ollama (localhost only — no cloud calls).
// Brief description in → professional narrative + optional task split out.

function parseJsonLoose(s) {
  try { return JSON.parse(s); } catch { /* fall through */ }
  const m = String(s).match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* fall through */ }
  }
  return null;
}

// The editable part of the prompt (Settings → AI). The format contract below
// is ALWAYS appended so custom instructions can't break response parsing.
// POSITIVE-ONLY rules (spec 2026-08-01 §1). Every constraint is phrased as
// what to do, and no rule contains a literal phrase to avoid or a placeholder
// name. This is not stylistic: a design prototype that listed forbidden
// phrases emitted them verbatim, and invented a person named after the
// placeholder in its own name-formatting rule. A small model treats any string
// in the prompt as vocabulary, whatever the surrounding sentence claims.
//
// The old default also contradicted itself ("make reasonable conjecture" vs
// "do not invent"), which llama3.1:8b resolved by padding — the filler David
// reported. Substance now comes from the exemplars and pairs appended by
// buildVoiceContext(), not from prose here.
export const DEFAULT_AI_INSTRUCTIONS = `You are a legal billing assistant. The attorney types terse shorthand for work performed. You render it as a billing narrative in the attorney's own voice.

Match the length, rhythm and register of the attorney's entries shown below. Brevity is the point: most entries are a single sentence.

Those entries show you how the attorney writes. Take only their shape. Every name, document and subject in your answer comes from the attorney's description of this work.

- Write in present tense.
- Separate distinct tasks with semicolons. End with a period.
- Write a person as an initial and a surname when the description or the matter history gives you their surname. A name you cannot match that way stays exactly as the attorney typed it.
- Expand abbreviations into the full document name.
- State what the work touched: the document, the person, the subject. Stop there.
- Every noun in your output must trace to a word the attorney wrote. Where the shorthand names no subject, leave it unnamed.
- Drop articles wherever the attorney's entries drop them.`;

// NOTE on casing (2026-08-11, third pass). Both contracts below used to end
// their fragment rule with "the first word is a lowercase verb". David asked
// why the split case-folds proper nouns when plain Expand never does, and he
// was right that the difference is the prompt, not the model: these were the
// only prompts in the app containing the word "lowercase", and the split was
// the only path that folded. An 8B applies a rule about the first word to the
// whole clause.
//
// Measured on llama3.1:8b against the live database, on the reported entry:
//
//   plain Expand (buildNarrateMessages — says nothing about case)   0/4 folded
//   this contract WITH "lowercase"                                  1/4 folded
//   this contract without it                                       0/12 folded
//
// The folding run lost "E. Hodgson", "Second Amendment", "Option Agreement"
// and "Memorandum" together. "verb" is kept because it anchors the clause to
// an action; only the word "lowercase" is gone. Nothing is lost by that:
// generateNarrative capitalises the leading clause itself, and David does not
// mind a capitalised fragment.
//
// Watch item, NOT caused by this change and not fixed by it: on some runs the
// model imports people and stock phrases from OTHER matters in the voice
// context ("email with J. Busse and C. Pierce regarding legal descriptions"
// for an entry naming neither). Measured on the same entry, 5 runs each: with
// the few-shot pairs 2/5, without them 5/5 — so the pairs spliced in below
// reduce it. A later batch of 10 came back clean, so the rate swings hard.
// Dropping the exemplar block for the rewrite contract was tried and measured
// 0/5 against 0/5 — no evidence either way, so it was not changed.
export function formatContract(codes) {
  return `Rules for tasks:
- The tasks account for every distinct piece of work in the description. Where the attorney separated clauses with semicolons, give one task per clause, in the same order. Up to 8 tasks.
- task_code MUST be one of: ${codes.join(', ')}.
- fragment: the billing-narrative clause for that task, in the same voice and at the same length as the attorney's entries above. Keep the documents, parties and subject matter that belong to that task. Use matter context to identify the subject and expand plausible steps within the stated work. The first word is a verb; no trailing period.
- share: fraction of the total time for that task; all shares sum to 1.

Respond with ONLY this JSON, no other text:
{"narrative": "...", "tasks": [{"task_code": "...", "fragment": "...", "share": 0.5}]}`;
}

// The contract for a split the attorney has ALREADY made (2026-08-11
// feedback). When the narrative box holds "a; b; c" the semicolons are the
// division — asking an 8B to work out the division again is what dropped a
// clause on a third of runs, reordered them on others, and merged two into
// one. Measured on llama3.1:8b, the same narrative under this 1:1 contract
// came back as exactly N tasks, in order, three runs out of three. The model
// is left with the job it is actually good at: writing the clause.
export function rewriteContract(codes, n) {
  return `The attorney has already divided this work into ${n} tasks and numbered them below. Rewrite each one as a billing-narrative clause, in the attorney's voice.

- Answer with exactly ${n} tasks, one for each numbered line, in the same order.
- Task 1 rewrites line 1, task 2 rewrites line 2, and so on. Each task covers its own line and no other.
- task_code MUST be one of: ${codes.join(', ')}.
- fragment: that line rewritten. Expand the attorney's abbreviations into full document names and keep every party, document and subject it names. Use matter context to identify the subject and expand plausible steps within that line; retain its distinct work. The first word is a verb; no trailing punctuation.

Respond with ONLY this JSON, no other text:
{"tasks": [{"task_code": "...", "fragment": "..."}]}`;
}

export function systemPrompt(codes, custom, voice, { clauseCount = 0, model } = {}) {
  const instructions = usesLeanContext(model) ? 'Write concise present-tense billing clauses for only the supplied tasks. Expand abbreviations without adding activities, recipients or outcomes.' : isNarrativeModel(model) ? narrativeInstructions(custom).replace('Return only the narrative', 'Return the requested JSON') : String(custom || '').trim() || DEFAULT_AI_INSTRUCTIONS;
  const contract = clauseCount >= 2 ? rewriteContract(codes, clauseCount) : formatContract(codes);
  return `${instructions}${isNarrativeModel(model) ? '' : (voice && voice.prompt) || ''}\n\n${contract}`;
}

// Narrative requests receive attributable finalized history on the exact matter.
// Use the brief to retrieve older matching work alongside recent chronology.
// Historical pair export shares this builder with a strict earlier-date cutoff.
export function matterAiContext(db, cmId, today, brief = '', model) {
  if (usesLeanContext(model)) return relevantMatterContext(db, cmId, today, brief);
  const summary = briefPromptContext(db, cmId, today, {query:brief});
  const history = matterHistory(db,cmId,{throughDate:today,brief,maxChars:summary?2300:3600}).text;
  return [summary,history].filter(Boolean).join('\n\n') || null;
}

// Keep the original raw-history path available when a compact brief confuses
// the small calibrated writer. Explicit caller context is retained by the route.
function matterFallbackContext(db,cmId,today,brief,context){
  return context?.startsWith('Running matter brief')?matterHistory(db,cmId,{throughDate:today,brief}).text:undefined;
}

// Hand-authored bootstrap pairs (spec §4). Deliberately generic — they exist
// only until real (brief → corrected narrative) pairs accumulate, at which
// point pickPairs displaces them permanently. Kept few and short so they teach
// the compression ratio without anchoring subject matter.
export const SEED_PAIRS = [
  { brief: 'rev lease; conf w client', seed: true,
    narrative: 'Review and analyze lease and confer with client regarding same.' },
  { brief: 'draft easement amendment per comments; send to client', seed: true,
    narrative: 'Draft revisions to easement amendment incorporating comments and transmit to client.' },
  { brief: 'tc w opposing counsel re discovery', seed: true,
    narrative: 'Telephone conference with opposing counsel regarding discovery responses.' },
  { brief: 'emails w title co re escrow', seed: true,
    narrative: 'Email with title company regarding escrow.' },
  // Demonstrates the two cases prose rules could not hold (measured
  // 2026-08-01): a first name with no known surname stays as typed rather
  // than being resolved to someone borrowed from the exemplars, and an
  // unnamed party stays unnamed rather than acquiring a name.
  { brief: 'rev easement; talked to mike about it', seed: true,
    narrative: 'Review and analyze easement and confer with Mike regarding same.' },
  { brief: 'draft ltr to county re permit condition', seed: true,
    narrative: 'Draft letter to County regarding permit condition.' },
];

// The voice layer: real narratives as style exemplars, the shortcuts table as
// an abbreviation authority, and few-shot pairs as chat turns. Returns a
// prompt fragment plus the turns to splice in before the live request.
//
// Two filters, both load-bearing:
//   narrative_ai = 0   — text David wrote or corrected. Without it,
//     recency-weighted selection feeds the model's own output back as "the
//     attorney's voice" and compounds the verbosity this design removes.
//   status = 'finalized' — the version David signed off on. Narratives
//     autosave every 600ms, so a draft is a moving target: mid-thought wording
//     would be taught as readily as the wording he settled on.
const FINAL = "deleted_at IS NULL AND status = 'finalized' AND narrative_ai = 0";

export function buildVoiceContext(db, { cmId = null, brief = '', seedPairs = null, model } = {}) {
  if (usesLeanContext(model)) return { prompt: LEAN_CONTEXT_RULE, turns: [] };
  if (!db) return { prompt: '', turns: [] };

  const own = cmId == null ? [] : db.prepare(`
    SELECT narrative FROM entries
    WHERE ${FINAL} AND cm_id = ?
      AND narrative IS NOT NULL AND length(trim(narrative)) > 0
    ORDER BY date DESC LIMIT 60
  `).all(cmId).map((r) => r.narrative);

  const recent = db.prepare(`
    SELECT narrative FROM entries
    WHERE ${FINAL}
      AND narrative IS NOT NULL AND length(trim(narrative)) > 0
    ORDER BY date DESC LIMIT 200
  `).all().map((r) => r.narrative);

  const exemplars = pickExemplars(own.concat(recent), { count: 6 });

  const pool = db.prepare(`
    SELECT ai_brief AS brief, narrative, cm_id, date FROM entries
    WHERE ${FINAL}
      AND ai_brief IS NOT NULL AND length(trim(ai_brief)) > 0
      AND narrative IS NOT NULL AND length(trim(narrative)) > 0
    ORDER BY date DESC LIMIT 300
  `).all();
  const seeds = seedPairs && seedPairs.length ? seedPairs : SEED_PAIRS;
  const pairs = pickPairs(pool, seeds, { count: 6, cmId, brief });

  // The exemplars teach voice and belong in every call. The shortcuts
  // glossary used to ride along here as an expansion authority, but the entry
  // box already expands shortcuts deterministically as David types, so the
  // model never sees them — and for rewrites the list could only tempt the
  // model into putting the shorthand back (2026-08-06). Removed on the
  // 2026-08-31 prompt audit: it restated a solved problem in every request.
  return {
    prompt: exemplars.length
      ? `\n\nThe attorney's entries, showing the voice and register to write in:\n${exemplars.join('\n')}`
      : '',
    turns: pairs.flatMap((p) => [
      { role: 'user', content: `Work done: ${p.brief}` },
      { role: 'assistant', content: p.narrative },
    ]),
  };
}

// Labels the few-shot turns for what they are (2026-08-31 audit: the pairs
// appeared in the transcript with no explanation of what they were doing
// there). A small model imitates them either way; the label removes the
// ambiguity about whether they are live work.
export const FEW_SHOT_NOTE = `\n\nThe earlier turns of this conversation are worked examples of this exact task — the attorney's input, then the finished answer. Imitate them; their content is not part of the current request.`;

export const NAME_RESOLUTION_RULE = `\n\nThe context may list people and phrases from this matter's history. When the description refers to someone informally (first name, initials, or nickname), use the matching name from that history — e.g. "jeff" becomes "J. Larson" if that is the only plausible match. Keep names with no clear match exactly as written; never invent people who appear in neither the description nor the history.`;

// How long Ollama holds the model in memory after a request. David wants the
// model gone 10 minutes after he stops using it (2026-10-31). The browser
// re-warms on a heartbeat only while he is giving real input (see
// public/js/lib/warm.js), so this deadline keeps moving out during work and
// expires shortly after it stops, which hands the memory back.
const KEEP_ALIVE = '10m';

export async function checkOllamaReachable(url) {
  try {
    const resp = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (resp.ok) {
      const data = await resp.json();
      return { reachable: true, models: (data.models || []).map((m) => m.name) };
    }
  } catch { /* ollama down */ }
  return { reachable: false, models: [] };
}

// Ground the prose in the entry's recorded hours (2026-07-14 feedback: a
// 0.1h entry must not read like a multi-hour work block). Returns '' when
// the caller doesn't know the time, so nothing is ever invented.
export function timeGroundingRule(totalHours) {
  const h = Number(totalHours);
  if (!Number.isFinite(h) || h <= 0) return '';
  const mins = Math.round(h * 60);
  return `\n\nThe recorded time for this entry is ${h} hours (${mins} minutes). The narrative must describe only what could plausibly be done in that time: under half an hour is a single brief action in one short sentence; only longer entries justify multiple actions or extended detail.`;
}

// The two rewrite asks, kept in one place so the demonstrations below are
// worded identically to the live request — a few-shot turn only teaches if the
// model reads it as the same kind of question. Narrative first, instruction
// last (2026-08-31 prompt audit: David wanted a clear call to action at the
// END of the request, closest to where the model starts writing).
//
// "longer" is the Expand button's mode: David writes a decent narrative and
// wants a fuller, somewhat longer one, with the model filling in the steps he
// plausibly performed. Guessing detail is invited; new people and documents
// are not.
export const REWRITE_ASK = {
  shorter: (n) => `Billing narrative:\n\n${n}\n\nRewrite this narrative to be tighter and shorter while keeping every distinct piece of work.`,
  longer: (n) => `Billing narrative:\n\n${n}\n\nRewrite this narrative as a fuller, more detailed version, somewhat longer than the original. Unpack each task into the concrete steps the attorney plausibly performed to complete it. Keep every party, document and subject named in the narrative; do not add people or documents it does not name.`,
};

// What "shorter" is allowed to cut, shown rather than stated (2026-08-06
// feedback: told to tighten, llama3.1:8b shrank "A. Hollowell" to "AH" and
// "Purchase and Sale Agreement" to "PSA" — a prose rule saying "keep names in
// full" would only have put more short forms in front of it). The pairs cut
// articles and doubled verbs while every name and document title survives
// intact. House fictional names only.
export const REWRITE_SHOTS = {
  shorter: [{
    before: 'Review and analyze the Purchase and Sale Agreement and confer with J. Larson regarding the escrow schedule; draft the revisions to the easement amendment.',
    after: 'Review Purchase and Sale Agreement and confer with J. Larson regarding escrow schedule; draft revisions to easement amendment.',
  }],
  // The "longer" pair demonstrates the licensed kind of guessing: provisions
  // a lease review plausibly covered and a summary step — detail about HOW
  // the named work was done, never a new party or document. House fictional
  // content only.
  longer: [{
    before: 'Review lease and email client.',
    after: 'Review and analyze lease with attention to term, renewal and assignment provisions; prepare summary of key issues and email to client regarding same.',
  }],
};

export function rewriteShots(mode, overrides) {
  const shots = overrides && overrides[mode] && overrides[mode].length
    ? overrides[mode] : (REWRITE_SHOTS[mode] || []);
  return shots.flatMap((s) => [
    { role: 'user', content: REWRITE_ASK[mode](s.before) },
    { role: 'assistant', content: s.after },
  ]);
}

// Plain-text narrative prompt (NO JSON contract — unlike /ai/expand) shared
// by the background suggested-narrative refinement and the streaming
// /api/ai/narrate endpoint (Task 6 / spec §6 "faster AI narration").
export function buildNarrateMessages({ model, instructions, brief, narrative, mode = 'draft', context, totalHours, voice, rewriteShotsOverride }) {
  if (isNarrativeModel(model)) return calibratedMessages({ brief, narrative, mode, context, totalHours, instructions });
  const base = usesLeanContext(model) ? 'Write concise attorney billing narratives in present tense, separated by semicolons, ending with a period. Expand abbreviations and clarify the supplied work. Preserve all stated tasks. Add at most a few words per task; never invent additional steps, issues, provisions, meetings, documents, recipients or outcomes.' : String(instructions || '').trim() || DEFAULT_AI_INSTRUCTIONS;
  const rewriting = mode === 'shorter' || mode === 'longer';
  const voicePrompt = usesLeanContext(model) ? LEAN_CONTEXT_RULE : (voice && voice.prompt) || '';
  // Few-shot pairs sit between the system prompt and the live request so the
  // model reads them as prior exchanges it should imitate. Rewrites get their
  // OWN demonstrations: the voice pairs are shorthand→narrative, which is the
  // wrong transformation for an input that is already finished prose.
  const shots = usesLeanContext(model) ? [] : rewriting ? rewriteShots(mode, rewriteShotsOverride) : ((voice && voice.turns) || []);
  // "longer" must out-shout the base instructions' brevity rule — the ask is
  // a fuller entry, so the exception is stated in the system prompt too, not
  // only in the live request (2026-08-31 audit).
  const modeNote = !usesLeanContext(model) && mode === 'longer'
    ? '\n\nFor this request the attorney wants a fuller entry than usual: somewhat longer than the narrative given, with each task unpacked into the concrete steps plausibly performed.'
    : '';
  const system = `${base}${voicePrompt}${modeNote}\n\nRespond with ONLY the billing narrative itself — plain text. No JSON, no quotes, no preamble, no explanations.\n\nNever include time amounts, durations, or task-billing parentheticals such as "(0.5)" — the app records time separately from the narrative text.${timeGroundingRule(totalHours)}${context ? NAME_RESOLUTION_RULE : ''}${shots.length ? FEW_SHOT_NOTE : ''}`;
  const user = rewriting
    ? [context, usesLeanContext(model) ? `Current work notes: ${narrative}\n${mode === 'shorter' ? 'Shorten' : 'Rewrite'} these notes at the same level of detail. Keep the same tasks and recipients. Return only the narrative.` : REWRITE_ASK[mode](narrative)].filter(Boolean).join('\n\n')
    : [context, `Work done: ${brief}`, 'Write the finished billing narrative for this work.'].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: system }, ...shots, { role: 'user', content: user }];
}

// Background refinement of a timer's pre-computed narrative (spec §6,
// "suggested narrative on timer start": phrasebook first, "optional async
// llama3.1 pass"). FIRE-AND-FORGET: callers must never block a request on
// this — timers.js calls it as `refineSuggestedNarrative(deps, id).catch(...)`.
// No-op when AI is disabled (the default, so tests without a stub are
// unaffected). The UPDATE is guarded by running=1 so a refinement finishing
// after the stop (llama3.1:8b can take minutes) can't clobber anything.
export async function refineSuggestedNarrative({ db, clock }, timerId) {
  const cfg = getSetting(db, 'ai') || {};
  if (!cfg.enabled) return;
  const timer = db.prepare(
    'SELECT t.id, t.name, t.cm_id, m.short_name FROM timers t JOIN matters m ON m.id = t.cm_id WHERE t.id=?'
  ).get(timerId);
  if (!timer) return;
  const brief = `Matter: ${timer.short_name || timer.name}. Timer label: ${timer.name}. Draft the single most likely billing narrative for today's work session on this matter.`;
  const messages = buildNarrateMessages({
    model: cfg.model,
    instructions: cfg.systemPrompt,
    brief,
    context: matterAiContext(db, timer.cm_id, todayLocal(clock ? clock() : new Date()), brief, cfg.model),
    voice: buildVoiceContext(db, { cmId: timer.cm_id, brief: timer.name, seedPairs: cfg.seedPairs, model: cfg.model }),
  });
  // think:false — a reasoning model (qwen3.6-35b) would otherwise spend
  // minutes on a hidden pass before answering, and nothing here reads it.
  // Ollama accepts the flag on models with no thinking mode at all.
  const resp = await fetch(`${cfg.url}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, stream: false, think: false, keep_alive: KEEP_ALIVE, options: localInferenceOptions(cfg.model, { temperature: isNarrativeModel(cfg.model) ? 0.2 : 0.3 }), messages }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!resp.ok) return;
  const data = await resp.json();
  const text = String((data.message && data.message.content) || '')
    .trim().replace(/^["']|["']$/g, '').slice(0, 300);
  if (!text || text.includes('{')) return; // refuse JSON-ish garbage
  if (containsTimeAmounts(text)) return; // refuse invented durations — keep the phrasebook suggestion
  db.prepare('UPDATE timers SET suggested_narrative=? WHERE id=? AND running=1').run(text, timerId);
}

function narrativeFailure(res,error,model,mode){
  const code=error.code||'ollama_unreachable';
  console.warn('AI narrative request failed',{model,mode,code,reason:error.message});
  return res.status(code==='ai_activity_mismatch'?422:502).json({error:code,message:error.message});
}

export function aiRouter({ db }) {
  const r = Router();

  r.get('/ai/status', async (req, res) => {
    const cfg = getSetting(db, 'ai') || {};
    const { reachable, models } = await checkOllamaReachable(cfg.url);
    res.json({
      enabled: !!cfg.enabled, model: cfg.model, url: cfg.url, reachable, models,
      systemPrompt: cfg.systemPrompt || '',
      defaultPrompt: DEFAULT_AI_INSTRUCTIONS,
      defaultSeedPairs: SEED_PAIRS,
      defaultRewriteShots: REWRITE_SHOTS,
    });
  });

  // Preload the model into Ollama's memory when an entry opens, so the first
  // real generation during that entry doesn't also pay the load cost. An
  // empty `messages` array is Ollama's documented no-op preload — it loads
  // without generating. Fire-and-forget: the caller (entry editor mounting)
  // must never wait on this, and an unreachable Ollama here is no different
  // from any other AI call failing later.
  r.post('/ai/warm', (req, res) => {
    const cfg = getSetting(db, 'ai') || {};
    if (!cfg.enabled) return res.status(204).end();
    fetch(`${cfg.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, messages: [], keep_alive: KEEP_ALIVE, ...(isAcceleratedQwen(cfg.model) ? { options: localInferenceOptions(cfg.model) } : {}) }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {});
    res.status(202).end();
  });

  r.post('/ai/expand', async (req, res) => {
    const cfg = getSetting(db, 'ai') || {};
    if (!cfg.enabled) return res.status(400).json({ error: 'ai_disabled' });
    const b = req.body || {};
    // "Expand → split into tasks" seeds from whatever the narrative box shows,
    // and an AUTO narrative shows a task-billing parenthetical per clause. The
    // amounts are the app's own bookkeeping — the model is being asked about
    // the work, and `totalHours` already tells it the time (2026-08-11).
    const brief = stripTimeAmounts(String(b.brief || '').trim());
    if (!brief) return res.status(400).json({ error: 'Describe the work first.' });
    const totalHours = b.totalHours != null ? Number(b.totalHours) : null;

    // The caller sends `clauses` when the attorney has ALREADY divided the
    // work (an allocated narrative — see the entry editor). That switches the
    // request from "split this" to "rewrite each of these", which is the only
    // form llama3.1:8b answers reliably.
    const clauses = (Array.isArray(b.clauses) ? b.clauses : [])
      .map((c) => stripTimeAmounts(String(c || '').trim()))
      .filter(Boolean)
      .slice(0, 12);
    const rewriting = clauses.length >= 2;

    const codes = db.prepare(
      'SELECT name FROM task_codes WHERE active=1 ORDER BY sort_order, id').all().map((x) => x.name);
    const matterCtx = matterAiContext(db, b.cm_id, todayLocal(new Date()), brief, cfg.model);
    const voice = buildVoiceContext(db, { cmId: b.cm_id, brief, seedPairs: cfg.seedPairs, model: cfg.model });

    if (isNarrativeModel(cfg.model)) {
      const sourceClauses = rewriting ? clauses : brief.split(';').map(x=>x.trim()).filter(Boolean).slice(0,8);
      if(!sourceClauses.length)return res.status(400).json({error:'Describe the work first.'});
      const controller=new AbortController();
      res.once('close',()=>{if(!res.writableEnded)controller.abort();});
      try {
        const result=await reviewedNarrative(cfg,{mode:'longer',brief,narrative:brief,context:matterCtx,fallbackContext:matterFallbackContext(db,b.cm_id,todayLocal(new Date()),brief,matterCtx),totalHours},controller.signal);
        const mapped=reviewedFragments(sourceClauses,result.narrative);
        const fragments=mapped||sourceClauses.map(x=>x.replace(/^./,s=>s.toUpperCase()).replace(/[.;]+$/,''));
        const hours=totalHours?allocateTenths(totalHours,fragments.map(()=>1)):null;
        const tasks=fragments.map((fragment,i)=>({task_code:reviewedTaskCode(sourceClauses[i],codes),fragment,hours:hours?hours[i]:null}));
        return res.json({narrative:tasks.map(x=>x.fragment).join('; ')+'.',tasks,debug:{model:cfg.model,mode:'expand',...result,narrative:undefined,generated_narrative:result.narrative,retained_original:!mapped}});
      }catch(e){if(controller.signal.aborted)return;return narrativeFailure(res,e,cfg.model,'expand');}
    }

    // Assembled once so the audit record below is byte-for-byte what Ollama
    // receives (2026-08-31: David wants to see the exact prompt per request).
    const messages = [
      // The voice block sits before the JSON contract so the format
      // rules stay last and closest to the request — the exemplars
      // teach register, the contract still owns the response shape.
      { role: 'system', content: systemPrompt(codes, cfg.systemPrompt, voice, { clauseCount: clauses.length, model: cfg.model }) + timeGroundingRule(totalHours) + (matterCtx ? NAME_RESOLUTION_RULE : '') + (!isNarrativeModel(cfg.model) && voice.turns.length ? FEW_SHOT_NOTE : '') },
      // The few-shot pairs, which this route built and then dropped on
      // the floor until 2026-08-11. /ai/narrate has always spliced them
      // in, and that is the whole reason plain Expand reads well while
      // Expand → split into tasks did not: the split was the ONLY AI
      // path in the app running with no demonstrations at all. Measured
      // on llama3.1:8b, adding them turned "draft psa; review loi; email
      // w client re title co comments" from two tasks (the email clause
      // silently gone) into three, properly expanded, and stopped the
      // model answering in gerunds and inventing a person who appears
      // nowhere in the brief. They go AFTER the system message for the
      // same reason as in buildNarrateMessages — prior exchanges to
      // imitate, not instructions to follow.
      ...(isNarrativeModel(cfg.model) ? [] : voice.turns),
      {
        role: 'user',
        content: [
          matterCtx,
          rewriting
            ? clauses.map((c, i) => `${i + 1}. ${c}`).join('\n')
            : (totalHours
              ? `Total time: ${totalHours} hours.\nWork done: ${brief}`
              : `Work done: ${brief}`),
        ].filter(Boolean).join('\n\n'),
      },
    ];

    let content;
    try {
      const resp = await fetch(`${cfg.url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          stream: false,
          think: false,
          keep_alive: KEEP_ALIVE,
          format: 'json',
          options: localInferenceOptions(cfg.model, { temperature: isNarrativeModel(cfg.model) ? 0.2 : 0.3 }),
          messages,
        }),
        // 12B on CPU can be slow — generous timeout.
        signal: AbortSignal.timeout(180_000),
      });
      if (!resp.ok) throw new Error(`ollama returned ${resp.status}`);
      const data = await resp.json();
      content = data.message && data.message.content;
    } catch (e) {
      return res.status(502).json({
        error: 'ollama_unreachable',
        message: `Could not reach the local model: ${e.message}`,
      });
    }

    const parsed = parseJsonLoose(content);
    const rawTasks = parsed && Array.isArray(parsed.tasks) ? parsed.tasks : [];
    // The rewrite contract asks for tasks only — there is no narrative to
    // write, because the attorney already wrote it. The split contract still
    // has to produce one.
    const unusable = !parsed || (rewriting ? rawTasks.length === 0 : typeof parsed.narrative !== 'string');
    if (unusable) {
      return res.status(502).json({ error: 'ai_bad_response', message: 'Model returned unusable output — try again.' });
    }
    const tasks = rawTasks.slice(0, rewriting ? clauses.length : 8).map((t) => ({
      task_code: codes.includes(t.task_code) ? t.task_code : (codes[0] || ''),
      fragment: String(t.fragment || '').trim().slice(0, 400),
      share: Number(t.share) > 0 ? Number(t.share) : 0,
    }));
    const hours = totalHours && tasks.length
      ? allocateTenths(totalHours, tasks.map((t) => t.share))
      : null;

    res.json({
      narrative: typeof parsed.narrative === 'string' ? parsed.narrative.trim() : '',
      tasks: tasks.map((t, i) => ({
        task_code: t.task_code,
        fragment: t.fragment,
        hours: hours ? hours[i] : null,
      })),
      // The exact request that produced this answer, for the editor's
      // "Last AI request" audit view.
      debug: { model: cfg.model, temperature: isNarrativeModel(cfg.model) ? 0.2 : 0.3, messages },
    });
  });

  // Streamed narrative (spec §6 "faster AI narration"): plain-text tokens as
  // NDJSON lines — {"token":"…"} per chunk, then {"done":true,"narrative":…}
  // — so the UI renders while llama3.1:8b grinds (~180s on CPU). Fails as
  // normal JSON before the first byte; as an {"error":…} line after.
  // Unlike /ai/expand this never asks for JSON output — token streams of a
  // JSON document aren't displayable, so the structured task-split flow keeps
  // the blocking endpoint and this one owns narrative-only generation.
  r.post('/ai/narrate', async (req, res) => {
    const cfg = getSetting(db, 'ai') || {};
    if (!cfg.enabled) return res.status(400).json({ error: 'ai_disabled' });
    const b = req.body || {};
    const mode = ['draft', 'regenerate', 'shorter', 'longer'].includes(b.mode) ? b.mode : 'draft';
    const brief = String(b.brief || '').trim();
    const narrative = String(b.narrative || '').trim();
    if ((mode === 'shorter' || mode === 'longer') ? !narrative : !brief) {
      return res.status(400).json({ error: 'Describe the work first.' });
    }
    const matterCtx = matterAiContext(db, b.cm_id, todayLocal(new Date()), brief || narrative, cfg.model);
    const messages = buildNarrateMessages({
      model: cfg.model,
      instructions: cfg.systemPrompt, brief, narrative, mode,
      totalHours: b.totalHours,
      context: [b.context ? String(b.context).slice(0, 2000) : null, matterCtx]
        .filter(Boolean).join('\n\n') || null,
      voice: buildVoiceContext(db, { cmId: b.cm_id, brief: brief || narrative, seedPairs: cfg.seedPairs, model: cfg.model }),
      rewriteShotsOverride: cfg.rewriteShots,
    });

    if (isNarrativeModel(cfg.model)) {
      const controller = new AbortController();
      res.once('close',()=>{if(!res.writableEnded)controller.abort();});
      try {
        const result=await reviewedNarrative(cfg,{mode,brief,narrative,context:[b.context,matterCtx].filter(Boolean).join('\n\n'),fallbackContext:matterCtx?.startsWith('Running matter brief')?[b.context,matterFallbackContext(db,b.cm_id,todayLocal(new Date()),brief||narrative,matterCtx)].filter(Boolean).join('\n\n'):undefined,totalHours:b.totalHours},controller.signal);
        res.setHeader('Content-Type','application/x-ndjson');
        res.write(JSON.stringify({debug:{model:cfg.model,mode,...result,narrative:undefined}})+'\n');
        res.write(JSON.stringify({token:result.narrative})+'\n');
        return res.end(JSON.stringify({done:true,narrative:result.narrative})+'\n');
      }catch(e){if(controller.signal.aborted)return;return narrativeFailure(res,e,cfg.model,mode);}
    }

    // If the client goes away mid-stream (navigated off, or a regenerate
    // superseded this request), stop pulling tokens — otherwise Ollama keeps
    // generating for up to 180s with nobody reading. ServerResponse 'close'
    // fires on premature disconnect AND on normal completion; the
    // writableEnded guard limits the abort to the former.
    const upstream = new AbortController();
    res.on('close', () => { if (!res.writableEnded) upstream.abort(); });

    // regenerate wants a *different* sample; rewrites stay conservative
    const temperature = isNarrativeModel(cfg.model) ? 0.2 : mode === 'regenerate' ? 0.8 : 0.3;

    let resp;
    try {
      resp = await fetch(`${cfg.url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model, stream: true, think: false, keep_alive: KEEP_ALIVE,
          options: localInferenceOptions(cfg.model, { temperature }),
          messages,
        }),
        signal: AbortSignal.any([upstream.signal, AbortSignal.timeout(180_000)]),
      });
      if (!resp.ok || !resp.body) throw new Error(`ollama returned ${resp.status}`);
    } catch (e) {
      if (res.writableEnded || res.destroyed) return; // client already gone
      return res.status(502).json({
        error: 'ollama_unreachable',
        message: `Could not reach the local model: ${e.message}`,
      });
    }

    res.setHeader('content-type', 'application/x-ndjson');
    res.setHeader('cache-control', 'no-store');
    const send = (obj) => res.write(JSON.stringify(obj) + '\n');
    // First line: the exact request Ollama received, ahead of any token —
    // the editor's "Last AI request" audit view. Old clients ignore unknown
    // line shapes, so this is safe to prepend.
    send({ debug: { model: cfg.model, mode, temperature, messages } });
    let full = '';
    try {
      let buf = '';
      // Stateful decoder: a multi-byte UTF-8 sequence (em dash, curly quote)
      // can straddle two network chunks; per-chunk toString() would corrupt
      // it to U+FFFD.
      const decoder = new TextDecoder('utf-8');
      for await (const chunk of resp.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let data;
          try { data = JSON.parse(line); } catch { continue; }
          const token = data.message && data.message.content;
          if (token) { full += token; send({ token }); }
        }
      }
      decoder.decode(); // flush (NDJSON ends with \n, so nothing pending)
      send({ done: true, narrative: full.trim() });
    } catch (e) {
      // Client-gone aborts land here too — never write to a dead socket.
      if (!res.writableEnded && !res.destroyed) {
        send({ error: 'ai_stream_failed', message: e.message });
      }
    }
    if (!res.writableEnded) res.end();
  });

  return r;
}
