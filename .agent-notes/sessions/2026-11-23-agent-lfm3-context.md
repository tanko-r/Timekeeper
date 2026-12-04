# LFM3 narrative context
Date: 2026-11-23, America/Los_Angeles. Agent: Codex. Session ID: unknown.
Project: /home/david/Projects/timekeeper-prod
Goal: review generated/edited pairs and reduce irrelevant context for LFM3 1.7B.
Reviewed saved entries 918, 916, 902, 900, 899, 898, 897, 895 locally. Avoid copying matter facts into session notes. Evidence: stored ai_brief, ai_draft, narrative fields; model attribution is not persisted per pair.
Changes: server/lib/narrativeContext.js; model-aware integration in server/routes/ai.js across narration, task splitting, timer refinement. LFM3 excludes style excerpts, demonstration pairs and historical activity summaries; receives matter identity and current work. Shorter model instructions and conservative rewrite ask reduce opportunities for imported content. Other model behavior retained. Existing unrelated workspace edits preserved.
Verification: 58 focused tests passed (aivoice, api.ai, narrativeContext). Three live replay records are private in ignored data/lfm3-context-review-final-2026-11-23.json. Replays showed remaining invention with expansion, so ask tightened further afterward. No fine-tuning performed. Restarted user timekeeper service using XDG_RUNTIME_DIR=/run/user/1000.
Limitations: generation remains variable; prompts do not guarantee factual fidelity. Need more genuinely corrected examples and held-out evaluation before fine-tuning. No commit or push.
