# Overnight timer: stop time back to yesterday (/todo)
- Date: 2026-12-13 PST. Agent: Claude Code. Project: /home/david/Projects/timekeeper-prod
- Search terms: "The stop time must be today", run_prev_entry_id, adjustRun, overnight
- Done: commit 3f04b80 (pushed), service restarted, TODO item and screenshot removed.
- Verified: npm test 839 pass / 3 fail; e2e all clear on 2 of 3 runs (1 flake, "new timer form").
- Open: 3 migration-replay tests in test/db.test.js fail on master (predates this change).
