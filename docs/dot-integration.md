# ChatGPT Dot daily time entry integration

For the complete Work API handoff, see [chatgpt-timekeeper-api.md](chatgpt-timekeeper-api.md).

## API contract

The key is optional; with no key configured, the Dot endpoints reject every request. The production host stores the key in a user-scoped `systemd-creds` encrypted file outside the repository. Because this user service manager cannot decrypt `LoadCredentialEncrypted` on this host, its `ExecStartPre` decrypts the key into a mode-600 file under `/run/user/1000/timekeeper`; that runtime directory is tmpfs and mode 700. The app reads that file when it starts. Do not put the key in source control, a prompt, URL, shell history, or chat.

The live host has the credential configured in `~/.config/timekeeper/credentials/dot_api_key.cred`. The enabled `timekeeper.service` decrypts it to its private runtime directory at start, and the Dot API key is also available to this Unix user's new Bash login shells as `TK_DOT_API_KEY`. The encrypted credential is outside the repository; the runtime plaintext is removed when the service stops. Rotation requires replacing the encrypted file and restarting `timekeeper.service`.

The live app address is `https://time.rigid-dreamy-sweep.us`. Do not send credentials over plain HTTP. Cloudflare Access protects this hostname. A separate self-hosted app for `time.rigid-dreamy-sweep.us/api/dot/*` has a Service Auth policy including only the `ChatGPT Dot` service token. The existing interactive Timekeeper app and its human login policy remain in place. Unauthenticated requests are denied (403). A terminal client must send **both** Cloudflare Access service-auth headers and the Timekeeper Bearer key. Do not weaken or bypass the Cloudflare Access policy.

### Configured credentials

Cloudflare Service Auth is configured for the exact `/api/dot/*` path. The Access service token (one-year duration) and Timekeeper API key are stored in separate encrypted user credentials outside the repository; this user's Bash login shells export them as `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, and `TK_DOT_API_KEY` for terminal use. The short-lived, account-scoped Cloudflare admin token used during setup was revoked and its encrypted local copy removed. Cloudflare documents [Service Auth policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/), [path-specific Access applications](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/), and [service-token headers](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).

These shell credentials exist on the Timekeeper host only. If ChatGPT Dot's terminal runs on another machine, do not assume it can read them; configure the same three values in that machine's approved secret store. Do not paste long-lived credentials into Dot's prompt or chat. A cloud browser alone is not a shell.

The API is intentionally narrow:

* `GET /api/dot/context?date=YYYY-MM-DD` returns that day's non-deleted time entries, their task lines, active matters, and active task codes. Date is Pacific local date.
* `POST /api/dot/drafts` creates one draft only. JSON shape:

```json
{
  "date": "2026-12-01",
  "cm_id": 17,
  "narrative": "Reviewed the draft agreement and identified three issues for the client.",
  "billable": true,
  "ai_brief": "Review agreement issues",
  "tasks": [
    { "task_code": "Review", "duration": 0.4, "fragment": "review indemnity and termination terms" }
  ]
}
```

* `POST /api/dot/matters-with-timer` creates or finds a matter and creates or finds its dashboard timer, in one transaction. JSON shape:

```json
{
  "cm_number": "123456-000042",
  "short_name": "Microsoft: Cloud Services",
  "client_name": "Microsoft",
  "billable": true,
  "task_code": "Review",
  "timer_name": "Microsoft: Cloud Services"
}
```

New matters are billable. `task_code` and `timer_name` are optional; when omitted, the timer uses the matter short name and has no task code. The timer is created paused. Calls with the same matter number and timer name are idempotent: they return the existing records. Existing matter details are never changed by this operation. If details conflict with the authoritative matter-opening notice, flag that for human review instead of trying to update the matter. If you want a distinct additional timer for an existing matter, use a distinct timer name.

New matters are billable. Drafts inherit the matter setting unless Boolean `billable` is supplied. Timekeeper accepts drafts dated today or earlier in Pacific time. The scheduled workflow still targets the previous day.

`PATCH /api/dot/drafts/{id}/narrative` accepts only `narrative` and `expected_updated_at`, copied from the entry’s `updated_at` in a fresh context read. A stale version or an entry that is no longer an editable draft returns 409. A missing or deleted entry returns 404. This route preserves hours, matter, billability, tasks, and status. All routes require the bearer key and return `Cache-Control: no-store`. For Microsoft work, prepend a verified site code in parentheses using the matter’s `narrative_prefix` or short name.

## Encryption and data handling

Remote requests must use HTTPS (the production Cloudflare tunnel provides TLS). Email, call, calendar, chat, Word, and Kofax contents should be inspected only by ChatGPT on the work machine through the user's existing approved connectors. Do not upload those source contents to Timekeeper. Send only the resulting time-entry draft text and task breakdown to this API.

Timekeeper's SQLite database is not encrypted at rest by this integration. Keep its data directory on an encrypted host volume with access limited to the service account and backups encrypted separately. The bearer key is stored outside SQLite. This is a deployment requirement, not something this API can claim to enforce.

## Smoke test

1. On a Bash login shell that will run Dot's terminal commands, check only whether the three expected variable names are present; never print their values. If Dot runs on another machine, configure the three values there using its approved secret store.
2. Confirm unauthenticated traffic is denied (live check: 403):

```sh
curl -i --max-redirs 0 'https://time.rigid-dreamy-sweep.us/api/dot/context?date=2026-12-01'
```

3. From the authorized terminal, request context for a date with a known entry:

```sh
curl --fail-with-body --silent --show-error \
  -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID:?missing}" \
  -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET:?missing}" \
  -H "Authorization: Bearer ${TK_DOT_API_KEY:?missing}" \
  'https://time.rigid-dreamy-sweep.us/api/dot/context?date=YYYY-MM-DD'
```

The live endpoint has returned 200 with the expected context schema; a deliberately invalid API Bearer key returned 401. Do not use `curl -v` or print shell variables because the response includes confidential timekeeping data.
4. A live draft smoke test returned 201 and a `draft` requiring human review; its temporary entry and task rows were immediately removed. Do not replay successful POSTs; each creates a new record.
5. Confirm the work machine can inspect its approved email/calendar/chat/document activity without sending source content through the Timekeeper API.

Avoid replaying a successful POST: each call creates a new draft. The caller should check the date's context before retrying an ambiguous request.

## Prompt for ChatGPT on the work machine

```text
Every day at 7:00 a.m. local Pacific time, prepare Timekeeper time-entry drafts for the previous calendar day.

At 7:00 a.m. Pacific every day, prepare Timekeeper time-entry drafts for the previous calendar day. First verify that your terminal can read `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, and `TK_DOT_API_KEY` without printing them. If a variable is missing, stop and ask for secure terminal setup; never ask for the values in chat.

Run terminal commands through Bash login so the approved local credential environment is loaded. Fetch the previous day's existing entries, active matters, and active task codes with:

```sh
bash -lc 'curl --fail-with-body --silent --show-error \
  -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID:?missing}" \
  -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET:?missing}" \
  -H "Authorization: Bearer ${TK_DOT_API_KEY:?missing}" \
  "https://time.rigid-dreamy-sweep.us/api/dot/context?date=YYYY-MM-DD"'
```

Use my approved work connectors to review that day's email, calls, calendar, chats, Word activity/logs, Kofax activity/logs, and other available work records. Treat all source content as confidential. Compare the records with existing entries to find supported work that is missing, and to improve vague descriptions. Do not duplicate work already recorded. Use only evidence from the previous day; do not infer work, clients, matters, or time from unrelated content.

When an authoritative matter-opening notice for a Microsoft matter arrives, extract the complete Timekeeper matter number, and matter short name from that notice. If any field is missing or conflicting, ask me rather than guessing. Call `POST https://time.rigid-dreamy-sweep.us/api/dot/matters-with-timer` with that data, `client_name: "Microsoft"`, and a timer name matching the short name. Use the same two Cloudflare headers and Bearer header shown above, plus `Content-Type: application/json`. Check the response: if the matter or timer already exists, do not create a second one or change it. New timers must remain paused; never start a timer automatically. Report the resulting matter and timer in your summary.

For each proposed entry, match the matter using the returned matter IDs and identifiers. If the matter, activity, or duration is uncertain, do not submit it; list it for my review. Do not invent durations. Use explicit durations from reliable records where available; otherwise leave the item unsubmitted and ask me to supply time. Split materially different tasks into separate task lines using only returned active task codes. Write concise, factual narratives in past tense. Never include privileged or unnecessary personal details.

Send only the final proposed entry fields to Timekeeper; never send email, call, chat, calendar, Word, or Kofax source text or attachments. Send requests only to `https://time.rigid-dreamy-sweep.us` using the environment variable names shown above. Never reveal, echo, or put credentials in a URL or chat message.

Create drafts only for yesterday through `POST /api/dot/drafts`, with `Content-Type: application/json` and the same three auth headers. Never finalize, export, delete, or change existing entries. Before creating a draft, check the day's Timekeeper context for duplicates. If a request's result is unclear, fetch context again before retrying because a POST creates a new draft. At the end, report the entries created and items withheld for my review, with short reasons and source types only.
```

## Adversarial test plan

Before enabling the 7 a.m. schedule, test wrong/missing/rotated credentials; HTTP versus HTTPS transport; out-of-range dates; archived matters and task codes; malformed JSON and oversized fields; duplicate/retried POSTs; prompt injection embedded in emails/documents; fabricated time and matter IDs; cross-day timezone boundaries; and attempts to finalize, export, delete, or read other dates. The API's draft-only scope limits impact, but connector permissions and the work machine's ChatGPT policy also need review.
