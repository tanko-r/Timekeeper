# Matter-brief nightly retry loop
Date: 2026-11-25, America/Los_Angeles. Agent: Claude Code. Session: 845c8d28-a03b-44ee-a7f0-4013be091c87.
Project: /home/david/Projects/timekeeper-prod
Found via the new `gpu` monitor (~/Projects/gpuwatch): qwen3.6-35b loaded every ~16 min, 24/7.
Cause: nightly pass 'partial' since 2026-11-21 (410 partial runs since 11-04). One matter's newest entry names a
participant by first name only; the model adds the full "X. Surname" form but cites only the new entry, so
validateBrief's person-citation check fails; temperature 0 repeats the identical draft on the corrective retry.
runMatterBriefJobs retried every 15 min with no cap. (No client facts recorded here on purpose.)
Commits: 8088a2d (NIGHTLY_ATTEMPTS=3, then wait for next night's hour; state gains failedPasses/failedFor),
4b20aca (repairPersonCitations: after the 2nd failed attempt, cite newest eligible entry + mark inferred, else drop claim).
Committed only my hunks via `git apply --cached`; pre-existing uncommitted Codex work (buildBriefRequest/localInference
etc.) left untouched and uncommitted. Each commit tested in a clean worktree (21 / 23 brief tests); full suite 828 pass
with the working tree. Real-model repro on a DB copy (scratchpad) went partial -> complete. Service restarted 22:4x.
Next: confirm the 22:56 pass completes; watch `gpu` tomorrow for the 2am run only.
Verified 22:57 PST: run 432 nightly complete (updated 1, skipped 12, no errors); retry loop cleared, next run is the 2am nightly.
