import { Router } from 'express';
import { BILLING_TASK_CODES } from '../lib/billingTasks.js';
import { ATTENTION_KINDS } from '../lib/attention.js';
import { isValidDate, todayLocal } from '../lib/dates.js';
import { cmsRouter } from './cms.js';
import { clientsRouter } from './clients.js';
import { loadEntry, enrich } from './entries.js';
import { exportRouter } from './export.js';
import { statsRouter } from './stats.js';
import { taskCodesRouter } from './taskcodes.js';
import { timersRouter } from './timers.js';

const CAPABILITIES = [
  ['GET', '/capabilities', 'Discover the supported endpoints'],
  ['GET', '/context?date=YYYY-MM-DD', 'Read one day with active matters and timekeeping task names'],
  ['GET', '/entries', 'Search entries by date range, matter, status or narrative, with pagination'],
  ['GET', '/entries/{id}', 'Read an entry, including hours, tasks, billing task code and version'],
  ['POST', '/drafts', 'Create a time entry draft'],
  ['PATCH', '/drafts/{id}/narrative', 'Replace a draft narrative using its current version'],
  ['GET', '/matters', 'List matters'],
  ['GET', '/matters/picker?q=...', 'Find matters by client, name or number'],
  ['GET', '/matters/{id}', 'Read a matter'],
  ['POST', '/matters', 'Create or find a billable matter'],
  ['POST', '/matters-with-timer', 'Create or find a billable matter and a named timer'],
  ['GET', '/clients', 'List clients'],
  ['GET', '/clients/{id}', 'Read a client'],
  ['GET', '/timers', 'List timers and their running state'],
  ['POST', '/timers', 'Create or find a paused timer for an existing matter'],
  ['POST', '/timers/{id}/start', 'Start a timer now; stops and files any other running timer'],
  ['POST', '/timers/{id}/stop', 'Stop a timer and file the accrued time'],
  ['GET', '/task-codes', 'List the active task names used on time entry lines'],
  ['GET', '/billing-task-codes', 'List RE billing task codes used by LFM3 and .TIM'],
  ['GET', '/stats?from=YYYY-MM-DD&to=YYYY-MM-DD', 'Read hours grouped by day, matter and task line'],
  ['GET', '/export/preview?from=YYYY-MM-DD&to=YYYY-MM-DD', 'Preview entries for export'],
  ['POST', '/export', 'Generate .TIM, CSV and text without stamping entries as exported'],
];

function wholeNumber(value, min, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function validRange(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string' || !isValidDate(from) || !isValidDate(to)) return false;
  const span = Date.parse(to) - Date.parse(from);
  return span >= 0 && span < 366 * 86_400_000;
}

function allow(methods, router) {
  return (req, res, next) => {
    const paths = methods[req.method];
    if (paths?.test(req.path)) return router(req, res, next);
    next();
  };
}

export function workRouter(deps) {
  const { db, clock } = deps;
  const r = Router();
  const rosterPaths = { GET: /^(?:\/|\/[1-9][0-9]*)$/ };
  const exports = exportRouter(deps);
  const stats = statsRouter(deps);
  const timers = timersRouter(deps);

  r.get('/capabilities', (req, res) => res.json({
    version: 1,
    base_path: '/api/dot',
    timezone: 'America/Los_Angeles',
    endpoints: CAPABILITIES.map(([method, path, description]) => ({ method, path, description })),
  }));

  r.get('/entries', (req, res) => {
    const q = req.query;
    const today = todayLocal(clock());
    if (q.date !== undefined && (q.from !== undefined || q.to !== undefined)) {
      return res.status(400).json({ error: 'Use date or from/to.' });
    }
    const from = q.date ?? q.from ?? today;
    const to = q.date ?? q.to ?? today;
    if (!validRange(from, to)) return res.status(400).json({ error: 'Use an ordered date range of at most 366 days.' });
    const limit = wholeNumber(q.limit ?? '25', 1, 100);
    const offset = wholeNumber(q.offset ?? '0', 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) return res.status(400).json({ error: 'Use limit 1–100 and a nonnegative offset.' });
    const matter = wholeNumber(q.cm_id, 1, Number.MAX_SAFE_INTEGER);
    if ((q.cm_id !== undefined && matter === null)
        || (q.status !== undefined && !['draft', 'finalized'].includes(q.status))
        || (q.billable !== undefined && !['0', '1'].includes(q.billable))
        || (q.q !== undefined && (typeof q.q !== 'string' || q.q.length > 200))) {
      return res.status(400).json({ error: 'Invalid cm_id, status, billable, or narrative search.' });
    }
    const where = ['deleted_at IS NULL', 'date BETWEEN ? AND ?'];
    const params = [from, to];
    if (matter !== null) { where.push('cm_id=?'); params.push(matter); }
    if (q.status !== undefined) { where.push('status=?'); params.push(q.status); }
    if (q.billable !== undefined) { where.push('billable=?'); params.push(Number(q.billable)); }
    if (q.q?.trim()) { where.push('instr(lower(narrative), lower(?)) > 0'); params.push(q.q.trim()); }
    const rows = db.prepare('SELECT * FROM entries WHERE ' + where.join(' AND ')
      + ' ORDER BY date DESC, id DESC LIMIT ? OFFSET ?').all(...params, limit + 1, offset);
    res.json({ from, to, entries: rows.slice(0, limit).map((entry) => enrich(db, entry)),
      next_offset: rows.length > limit ? offset + limit : null });
  });

  r.get('/entries/:id', (req, res) => {
    const id = wholeNumber(req.params.id, 1, Number.MAX_SAFE_INTEGER);
    const entry = id === null ? null : loadEntry(db, id);
    if (!entry || entry.deleted_at) return res.status(404).json({ error: 'Entry not found.' });
    res.json(entry);
  });

  r.use('/matters', allow({ GET: /^(?:\/|\/picker|\/[1-9][0-9]*)$/ }, cmsRouter(deps)));
  r.use('/clients', allow(rosterPaths, clientsRouter(deps)));
  r.use('/task-codes', allow({ GET: /^\/$/ }, taskCodesRouter(deps)));
  r.get('/billing-task-codes', (req, res) => res.json(Object.entries(BILLING_TASK_CODES)
    .map(([code, name]) => ({ code, name }))));

  r.use('/timers', allow({ GET: /^\/$/ }, timers));
  r.post(['/timers/:id/start', '/timers/:id/stop'], (req, res, next) => {
    if (wholeNumber(req.params.id, 1, Number.MAX_SAFE_INTEGER) === null) {
      return res.status(400).json({ error: 'Invalid timer ID.' });
    }
    if (req.body && Object.keys(req.body).length) {
      return res.status(400).json({ error: 'Timer start and stop accept an empty body.' });
    }
    next();
  });
  r.use('/timers', allow({ POST: /^\/[1-9][0-9]*\/(?:start|stop)$/ }, timers));

  const rangeQuery = (req, res, next) => {
    if (!validRange(req.query.from, req.query.to)) {
      return res.status(400).json({ error: 'Use an ordered from/to range of at most 366 days.' });
    }
    next();
  };
  r.get('/stats', rangeQuery, stats);
  r.get('/export/preview', rangeQuery, exports);
  r.post('/export', (req, res, next) => {
    const { from, to, includeDrafts = false, attention } = req.body || {};
    if (!validRange(from, to) || typeof includeDrafts !== 'boolean') {
      return res.status(400).json({ error: 'Use an ordered from/to range of at most 366 days and optional Boolean includeDrafts.' });
    }
    if (attention !== undefined && attention !== 'all' && !ATTENTION_KINDS.includes(attention)) {
      return res.status(400).json({ error: 'Unknown attention filter.' });
    }
    req.body = { from, to, includeDrafts, attention, markExported: false };
    return exports(req, res, next);
  });

  return r;
}
