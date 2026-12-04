import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestServer } from './helpers.js';
import { loadConfig } from '../server/config.js';

const KEY = 'test-only-dot-secret';
const auth = { authorization: `Bearer ${KEY}` };
const remote = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'test-SJC' };

async function withServer(fn) {
  const t = await startTestServer({ config: { DOT_API_KEY: KEY }, clock: () => new Date('2026-12-02T15:00:00-08:00') });
  try {
    const cm = (await t.fetchJson('POST', '/api/cms', { cm_number: '100001-000012', short_name: 'Integration test', billable: 1 })).body;
    await fn(t, cm);
  } finally { await t.close(); }
}

test('Dot API is bearer protected, no-store, and supplies only requested day plus reference data', () =>
  withServer(async (t, cm) => {
    assert.equal((await t.fetchJson('GET', '/api/dot/context?date=2026-12-01')).status, 401);
    const entry = await t.fetchJson('POST', '/api/entries', {
      date: '2026-12-01', cm_id: cm.id, narrative: 'Reviewed agreement.',
      tasks: [{ task_code: 'Review', duration: 0.4, fragment: 'review agreement' }],
    });
    assert.equal(entry.status, 201);
    const ctx = await t.fetchJson('GET', '/api/dot/context?date=2026-12-01', undefined, auth);
    assert.equal(ctx.status, 200);
    assert.equal(ctx.body.entries.length, 1);
    assert.equal(ctx.body.entries[0].tasks[0].duration, 0.4);
    assert.equal(ctx.body.matters[0].id, cm.id);
    assert.ok(ctx.body.task_codes.includes('Review'));
    assert.equal(ctx.body.timezone, 'America/Los_Angeles');
    assert.equal(ctx.headers.get('cache-control'), 'no-store');
    assert.equal((await t.fetchJson('GET', '/api/dot/context?date=bad', undefined, auth)).status, 400);
  }));

test('config loads the Dot API key from the systemd credential directory', async () => {
  const t = await startTestServer();
  try {
    writeFileSync(join(t.dir, 'dot_api_key'), KEY, { mode: 0o600 });
    const config = loadConfig({ TK_DATA_DIR: t.dir, TK_PORT: '0', TK_HOST: '127.0.0.1', CREDENTIALS_DIRECTORY: t.dir });
    assert.equal(config.DOT_API_KEY, KEY);
  } finally { await t.close(); }
});

test('Dot can create past and current drafts but cannot finalize or create a future entry', () =>
  withServer(async (t, cm) => {
    const body = { date: '2026-12-01', cm_id: cm.id, narrative: 'Reviewed agreement for renewal terms.', billable: true,
      tasks: [{ task_code: 'Review', duration: 0.4, fragment: 'review renewal provisions' }] };
    const made = await t.fetchJson('POST', '/api/dot/drafts', body, auth);
    assert.equal(made.status, 201);
    assert.equal(made.body.status, 'draft');
    assert.equal(made.body.requires_human_review, true);
    const saved = t.db.prepare('SELECT status, date FROM entries WHERE id=?').get(made.body.id);
    assert.deepEqual(saved, { status: 'draft', date: '2026-12-01' });
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...body, date: '2026-12-02' }, auth)).status, 201);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...body, date: '2026-12-03' }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', `/api/entries/${made.body.id}/finalize`, {}, { ...auth, ...remote })).status, 403,
      'Dot bearer token does not authorize general entry operations');
  }));

test('Dot changes only a draft narrative and rejects stale, finalized, or unauthorized edits', () =>
  withServer(async (t, cm) => {
    const made = await t.fetchJson('POST', '/api/dot/drafts', {
      date: '2026-12-02', cm_id: cm.id, narrative: 'Original narrative.', billable: true,
      tasks: [{ task_code: 'Review', duration: 0.2, fragment: 'review document' }],
    }, auth);
    assert.equal(made.status, 201);
    const id = made.body.id;
    const url = `/api/dot/drafts/${id}/narrative`;
    const context = async () => (await t.fetchJson('GET', '/api/dot/context?date=2026-12-02', undefined, auth)).body.entries[0];
    const before = await context();
    const edit = { narrative: '(YEL) Revised narrative.', expected_updated_at: before.updated_at };
    assert.equal((await t.fetchJson('PATCH', url, edit)).status, 401);
    assert.equal((await t.fetchJson('PATCH', url, { ...edit, billable: false }, auth)).status, 400);
    const updated = await t.fetchJson('PATCH', url, edit, auth);
    assert.equal(updated.status, 200);
    assert.notEqual(updated.body.updated_at, before.updated_at);
    assert.deepEqual(await context(), { ...before, narrative: edit.narrative, updated_at: updated.body.updated_at });
    assert.equal((await t.fetchJson('PATCH', url, edit, auth)).status, 409);
    t.db.prepare("UPDATE entries SET status='finalized' WHERE id=?").run(id);
    assert.equal((await t.fetchJson('PATCH', url, { ...edit, expected_updated_at: updated.body.updated_at }, auth)).status, 409);
    t.db.prepare('UPDATE entries SET deleted_at=? WHERE id=?').run(before.updated_at, id);
    assert.equal((await t.fetchJson('PATCH', url, edit, auth)).status, 404);
  }));

test('Dot rejects malformed/inactive matters, unknown task codes, invalid hours, and missing credentials', () =>
  withServer(async (t, cm) => {
    const base = { date: '2026-12-01', cm_id: cm.id, narrative: 'Work performed.', billable: false, tasks: [{ task_code: 'Review', duration: 0.2, fragment: 'review document' }] };
    const { billable: _ignored, ...missingBillability } = base;
    const inherited = await t.fetchJson('POST', '/api/dot/drafts', missingBillability, auth);
    assert.equal(inherited.status, 201);
    assert.equal(inherited.body.billable, true);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...base, billable: 'false' }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...base, cm_id: 999 }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...base, tasks: [{ ...base.tasks[0], task_code: 'shell' }] }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', { ...base, tasks: [{ ...base.tasks[0], duration: 30 }] }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', '/api/dot/drafts', base)).status, 401);
  }));

test('Dot matter intake creates a matter and dashboard timer once, and retries are idempotent', () =>
  withServer(async (t) => {
    const payload = { cm_number: '200001-000042', short_name: 'Microsoft: Cloud Services', client_name: 'Microsoft', task_code: 'Review' };
    const first = await t.fetchJson('POST', '/api/dot/matters-with-timer', payload, auth);
    assert.equal(first.status, 201);
    assert.equal(first.body.matterCreated, true);
    assert.equal(first.body.timerCreated, true);
    assert.equal(first.body.matter.cm_number, payload.cm_number);
    assert.equal(first.body.matter.billable, 1);
    assert.equal(first.body.timer.cm_id, first.body.matter.id);
    assert.equal(first.body.timer.name, payload.short_name);
    assert.equal(first.body.requires_human_review, true);

    const retry = await t.fetchJson('POST', '/api/dot/matters-with-timer', payload, auth);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.matterCreated, false);
    assert.equal(retry.body.timerCreated, false);
    assert.equal(retry.body.matter.id, first.body.matter.id);
    assert.equal(retry.body.timer.id, first.body.timer.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM matters WHERE cm_number=?').get(payload.cm_number).n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM timers WHERE cm_id=?').get(first.body.matter.id).n, 1);

    assert.equal((await t.fetchJson('POST', '/api/dot/matters-with-timer', { ...payload, cm_number: 'oops' }, auth)).status, 400);
    assert.equal((await t.fetchJson('POST', '/api/dot/matters-with-timer', { ...payload, task_code: 'admin' }, auth)).status, 400);
    await t.fetchJson('PATCH', `/api/cms/${first.body.matter.id}`, { status: 'archived' });
    assert.equal((await t.fetchJson('POST', '/api/dot/matters-with-timer', payload, auth)).status, 409);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM timers WHERE cm_id=?').get(first.body.matter.id).n, 1);
  }));

test('Work API exposes core operations while preserving scope and read-only export', () =>
  withServer(async (t) => {
    const call = (method, path, body) => t.fetchJson(method, '/api/dot' + path, body, auth);
    assert.equal((await t.fetchJson('GET', '/api/dot/capabilities')).status, 401);
    const caps = await call('GET', '/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.headers.get('cache-control'), 'no-store');
    assert.ok(caps.body.endpoints.some(({ method, path }) => method === 'POST' && path === '/matters'));
    assert.equal((await call('GET', '/settings')).status, 404);

    const details = { cm_number: '200001-000099', short_name: 'Warehouse Lease', client_name: 'Example' };
    const first = await call('POST', '/matters', { ...details, billable: false });
    assert.equal(first.status, 201);
    assert.equal(first.body.matter.billable, 1);
    const cm = first.body.matter;
    assert.equal((await call('POST', '/matters', details)).body.matterCreated, false);
    assert.equal((await call('GET', '/matters/' + cm.id)).body.cm_number, details.cm_number);
    assert.ok((await call('GET', '/matters/picker?q=Warehouse')).body.some(m => m.id === cm.id));
    assert.equal((await call('GET', '/clients/' + cm.client_id)).body.name, 'Example');
    assert.ok((await call('GET', '/billing-task-codes')).body.some(({ code }) => code === 'RE109'));

    const timer = await call('POST', '/timers', { cm_id: cm.id, name: 'Warehouse timer' });
    assert.equal(timer.status, 201);
    assert.equal(timer.body.timer.running, 0);
    const timerId = timer.body.timer.id;
    assert.equal((await call('POST', '/timers', { cm_id: cm.id, name: 'Warehouse timer' })).body.timer.id, timerId);
    assert.ok((await call('GET', '/timers')).body.some(x => x.id === timerId));
    assert.equal((await call('POST', '/timers/' + timerId + '/start', { minutesAgo: 20 })).status, 400);
    assert.equal((await call('POST', '/timers/' + timerId + '/start', {})).body.timer.running, 1);
    assert.equal((await call('POST', '/timers/' + timerId + '/stop', {})).body.timer.running, 0);
    assert.equal((await call('DELETE', '/timers/' + timerId)).status, 404);

    const body = { date: '2026-12-01', cm_id: cm.id, narrative: 'Review warehouse lease.',
      tasks: [{ task_code: 'Review', duration: 0.2, fragment: 'Review warehouse lease' }] };
    const firstDraft = await call('POST', '/drafts', body);
    assert.equal(firstDraft.body.billable, true);
    await call('POST', '/drafts', body);
    const query = '/entries?date=2026-12-01&q=warehouse&limit=1';
    assert.equal((await call('GET', query)).body.next_offset, 1);
    assert.equal((await call('GET', query + '&offset=1')).body.entries[0].id, firstDraft.body.id);
    assert.equal((await call('GET', '/entries/' + firstDraft.body.id)).body.total, 0.2);
    assert.equal((await call('POST', '/entries/' + firstDraft.body.id + '/finalize', {})).status, 404);
    t.db.prepare("UPDATE entries SET status='finalized' WHERE id=?").run(firstDraft.body.id);
    const range = { from: body.date, to: body.date };
    assert.equal((await call('GET', '/stats?from=2026-12-01&to=2026-12-01')).body.totalHours, 0.4);
    assert.equal((await call('GET', '/export/preview?from=2026-12-01&to=2026-12-01')).body.count, 1);
    assert.equal((await call('POST', '/export', { ...range, markExported: true })).body.count, 1);
    assert.equal(t.db.prepare('SELECT exported_at FROM entries WHERE id=?').get(firstDraft.body.id).exported_at, null);
    t.db.prepare('UPDATE entries SET deleted_at=? WHERE id=?').run('2026-12-02T12:00:00Z', firstDraft.body.id);
    assert.equal((await call('GET', '/entries/' + firstDraft.body.id)).status, 404);
  }));
