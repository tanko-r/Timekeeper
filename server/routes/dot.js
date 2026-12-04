import { Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isValidDate, todayLocal } from '../lib/dates.js';
import { validateCmNumber } from '../lib/validation.js';
import { splitCmNumber } from '../lib/cmNumber.js';
import { ensureClient, withNarrativePrefix } from './cms.js';
import { rebuildMatterMemory, recordAudit } from './entries.js';
import { workRouter } from './work.js';

function pacificDate(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

function validBearer(req, secret) {
  if (!secret) return false;
  const match = /^Bearer ([^\s]+)$/.exec(String(req.headers.authorization || ''));
  if (!match) return false;
  const a = createHash('sha256').update(match[1]).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

// Dot can read day context, write draft narratives, and create matters and timers.
export function dotRouter({ db, config, clock = () => new Date() }) {
  const r = Router();
  r.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!validBearer(req, config.DOT_API_KEY)) return res.status(401).json({ error: 'unauthorized' });
    next();
  });

  r.get('/context', (req, res) => {
    const date = String(req.query.date || '');
    if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    const entries = db.prepare(`SELECT id, date, cm_id, narrative, billable, status,
      total_override, created_at, updated_at FROM entries
      WHERE date=? AND deleted_at IS NULL ORDER BY id`).all(date).map((e) => ({
      ...e,
      tasks: db.prepare('SELECT task_code, duration, fragment FROM entry_tasks WHERE entry_id=? ORDER BY sort_order, id').all(e.id),
    }));
    const matters = db.prepare(`SELECT matters.id, cm_number, short_name, billable, status, fixed_fee,
      COALESCE(clients.site_code_prefix, 0) AS client_site_code_prefix
      FROM matters LEFT JOIN clients ON clients.id=matters.client_id
      WHERE status='active' ORDER BY short_name, cm_number`).all().map((row) => ({
      id: row.id, cm_number: row.cm_number, short_name: row.short_name, billable: row.billable,
      status: row.status, narrative_prefix: withNarrativePrefix(row).narrative_prefix,
    }));
    const taskCodes = db.prepare('SELECT name FROM task_codes WHERE active=1 ORDER BY sort_order, id').all().map((x) => x.name);
    res.json({ date, timezone: 'America/Los_Angeles', entries, matters, task_codes: taskCodes });
  });

  r.post('/drafts', (req, res) => {
    const b = req.body || {};
    if (!isValidDate(b.date) || b.date !== b.date.trim()) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    if (b.date > pacificDate(clock())) return res.status(400).json({ error: 'Dot may create drafts only for today or an earlier date.' });
    if (b.billable !== undefined && typeof b.billable !== 'boolean') return res.status(400).json({ error: 'billable must be true or false when supplied.' });
    const matter = Number.isSafeInteger(b.cm_id) && db.prepare("SELECT billable FROM matters WHERE id=? AND status='active'").get(b.cm_id);
    if (!matter) return res.status(400).json({ error: 'Unknown or inactive matter.' });
    const billable = b.billable ?? Boolean(matter.billable);
    const narrative = typeof b.narrative === 'string' ? b.narrative.trim() : '';
    if (!narrative || narrative.length > 2000) return res.status(400).json({ error: 'narrative must contain 1–2000 characters.' });
    if (!Array.isArray(b.tasks) || b.tasks.length < 1 || b.tasks.length > 12) return res.status(400).json({ error: 'tasks must contain 1–12 items.' });
    const codes = new Set(db.prepare('SELECT name FROM task_codes WHERE active=1').all().map((x) => x.name));
    const tasks = [];
    for (const task of b.tasks) {
      const duration = Number(task?.duration);
      const taskCode = String(task?.task_code || '').trim();
      const fragment = String(task?.fragment || '').trim();
      if (!codes.has(taskCode) || !Number.isFinite(duration) || duration <= 0 || duration > 24 || !fragment || fragment.length > 1000) {
        return res.status(400).json({ error: 'Each task needs an active task_code, duration 0–24 hours, and 1–1000 character fragment.' });
      }
      tasks.push({ taskCode, duration, fragment });
    }
    const total = tasks.reduce((sum, t) => sum + t.duration, 0);
    if (total > 24) return res.status(400).json({ error: 'Total duration cannot exceed 24 hours.' });
    const now = clock().toISOString();
    const created = db.transaction(() => {
      const ins = db.prepare(`INSERT INTO entries
        (date, cm_id, narrative, billable, status, source, narrative_manual, narrative_ai, ai_brief, ai_draft, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'draft', 'manual', 1, 1, ?, ?, ?, ?)`)
        .run(b.date, b.cm_id, narrative, billable ? 1 : 0,
          String(b.ai_brief || '').slice(0, 500) || null, narrative.slice(0, 2000), now, now);
      const insertTask = db.prepare('INSERT INTO entry_tasks (entry_id, task_code, duration, fragment, sort_order) VALUES (?, ?, ?, ?, ?)');
      tasks.forEach((t, i) => insertTask.run(ins.lastInsertRowid, t.taskCode, t.duration, t.fragment, i));
      rebuildMatterMemory(db, b.cm_id);
      return Number(ins.lastInsertRowid);
    })();
    res.status(201).json({ id: created, date: b.date, cm_id: b.cm_id, narrative, billable,
      status: 'draft', tasks, total, updated_at: now, requires_human_review: true });
  });

  r.patch('/drafts/:id/narrative', (req, res) => {
    const id = Number(req.params.id);
    if (!/^[1-9][0-9]*$/.test(req.params.id) || !Number.isSafeInteger(id)) {
      return res.status(400).json({ error: 'Invalid entry ID.' });
    }
    const { narrative: text, expected_updated_at: expectedUpdatedAt } = req.body || {};
    if (Object.keys(req.body || {}).some((key) => key !== 'narrative' && key !== 'expected_updated_at')) {
      return res.status(400).json({ error: 'Only narrative and expected_updated_at are accepted.' });
    }
    const narrative = typeof text === 'string' ? text.trim() : '';
    if (!narrative || narrative.length > 2000 || typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) {
      return res.status(400).json({ error: 'Provide a narrative of 1–2000 characters and expected_updated_at from context.' });
    }
    const now = clock();
    const result = db.transaction(() => {
      const row = db.prepare('SELECT * FROM entries WHERE id=? AND deleted_at IS NULL').get(id);
      if (!row) return { status: 404, error: 'Entry not found.' };
      if (row.status !== 'draft' || row.date > pacificDate(now)) {
        return { status: 409, error: 'Only current or past drafts can be edited.' };
      }
      if (row.updated_at !== expectedUpdatedAt) {
        return { status: 409, error: 'The entry changed. Fetch fresh context and review it before retrying.' };
      }
      let updatedAt = row.updated_at;
      if (row.narrative !== narrative) {
        const previous = Date.parse(row.updated_at);
        const nextVersion = Number.isFinite(previous) ? previous + 1 : now.getTime();
        updatedAt = new Date(Math.max(now.getTime(), nextVersion)).toISOString();
        db.prepare(`UPDATE entries SET narrative=?, narrative_manual=1, narrative_ai=1, ai_draft=?, updated_at=?
          WHERE id=?`).run(narrative, narrative, updatedAt, id);
        recordAudit(db, row, {}, updatedAt);
        rebuildMatterMemory(db, row.cm_id);
      }
      return { id, date: row.date, narrative, updated_at: updatedAt, status: 'draft', requires_human_review: true };
    }).immediate();
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  });

  // Matter intake upsert. A repeated notification for the same CM number
  // returns the existing matter and same-named timer instead of duplicating
  // them. It never overwrites a matter's established name or billing flags.
  const createMatter = (withTimer) => (req, res) => {
    const b = req.body || {};
    const cmNumber = String(b.cm_number || '').trim();
    const shortName = String(b.short_name || '').trim();
    if (!validateCmNumber(cmNumber)) return res.status(400).json({ error: 'cm_number must match 123456-123456 (or the app placeholder format).' });
    if (!shortName || shortName.length > 160) return res.status(400).json({ error: 'short_name must contain 1–160 characters.' });
    const clientName = typeof b.client_name === 'string' ? b.client_name.trim().slice(0, 160) : '';
    const timerName = String(b.timer_name || shortName).trim();
    if (withTimer && (!timerName || timerName.length > 160)) return res.status(400).json({ error: 'timer_name must contain 1–160 characters.' });
    const taskCode = b.task_code == null || b.task_code === '' ? null : String(b.task_code).trim();
    if (withTimer && taskCode && !db.prepare('SELECT 1 FROM task_codes WHERE name=? AND active=1').get(taskCode)) {
      return res.status(400).json({ error: 'Unknown or inactive task_code.' });
    }
    const now = clock().toISOString();
    const { clientNumber, matterNumber } = splitCmNumber(cmNumber);
    const result = db.transaction(() => {
      let matter = db.prepare('SELECT id, cm_number, short_name, billable, status, client_id FROM matters WHERE cm_number=?').get(cmNumber);
      let matterCreated = false;
      if (matter && matter.status !== 'active') return { blocked: true };
      if (!matter) {
        const clientWasNew = !db.prepare('SELECT 1 FROM clients WHERE client_number=?').get(clientNumber);
        const clientId = ensureClient(db, clientNumber, now);
        const insert = db.prepare(`INSERT INTO matters
          (cm_number, short_name, billable, favorite, fixed_fee, client_id, matter_number, created_at, updated_at)
          VALUES (?, ?, 1, 0, 0, ?, ?, ?, ?)`)
          .run(cmNumber, shortName, clientId, matterNumber, now, now);
        if (clientName) db.prepare("UPDATE clients SET name=?, updated_at=? WHERE id=? AND name=''").run(clientName, now, clientId);
        // Client-wide preference can only be set on initial client creation.
        if (clientWasNew && b.client_task_billing !== undefined) {
          db.prepare('UPDATE clients SET task_billing=?, updated_at=? WHERE id=?').run(b.client_task_billing === false ? 0 : 1, now, clientId);
        }
        matter = db.prepare('SELECT id, cm_number, short_name, billable, status, client_id FROM matters WHERE id=?').get(insert.lastInsertRowid);
        matterCreated = true;
      }
      return { matter, matterCreated,
        ...(withTimer ? pausedTimer(db, clock, { name: timerName, cmId: matter.id, taskCode }) : {}) };
    }).immediate();
    if (result.blocked) return res.status(409).json({ error: 'Matter exists but is inactive.' });
    res.status(result.matterCreated || result.timerCreated ? 201 : 200).json({ ...result, requires_human_review: true });
  };
  r.post('/matters', createMatter(false));
  r.post('/matters-with-timer', createMatter(true));

  r.post('/timers', (req, res) => {
    const { cm_id: cmId, name, task_code: taskCode = null } = req.body || {};
    if (!Number.isSafeInteger(cmId) || typeof name !== 'string' || !name.trim() || name.trim().length > 160) {
      return res.status(400).json({ error: 'Provide an active cm_id and a name of 1–160 characters.' });
    }
    if (!db.prepare("SELECT 1 FROM matters WHERE id=? AND status='active'").get(cmId)) {
      return res.status(400).json({ error: 'Unknown or inactive matter.' });
    }
    if (taskCode !== null && (typeof taskCode !== 'string'
        || !db.prepare('SELECT 1 FROM task_codes WHERE name=? AND active=1').get(taskCode))) {
      return res.status(400).json({ error: 'Unknown or inactive task_code.' });
    }
    const getOrCreate = db.transaction(() => pausedTimer(db, clock, { name: name.trim(), cmId, taskCode }));
    const result = getOrCreate.immediate();
    res.status(result.timerCreated ? 201 : 200).json(result);
  });

  r.use(workRouter({ db, config, clock }));
  r.use((req, res) => res.status(404).json({ error: 'Timekeeper API endpoint not found.' }));
  return r;
}

function pausedTimer(db, clock, { name, cmId, taskCode }) {
  const columns = 'id, name, cm_id, task_code, running';
  const existing = db.prepare(`SELECT ${columns} FROM timers WHERE cm_id=? AND name=? ORDER BY id LIMIT 1`).get(cmId, name);
  if (existing) return { timer: existing, timerCreated: false };
  const now = clock();
  const order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM timers').get().n;
  const id = db.prepare(`INSERT INTO timers (name, cm_id, task_code, sort_order, last_reset_date, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(name, cmId, taskCode, order, todayLocal(now), now.toISOString()).lastInsertRowid;
  return { timer: db.prepare(`SELECT ${columns} FROM timers WHERE id=?`).get(id), timerCreated: true };
}
