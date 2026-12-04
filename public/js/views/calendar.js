import { api, downloadTimeExport } from '/js/api.js';
import {
  html, TimExportCheckbox, useState, useAsync, Spinner, ErrorBox, fmtHours, fmtDateLong, addDays, todayStr, emitToast, Icon,
} from '/js/ui.js';
import { rangeFor } from '/js/lib/daterange.js';
import { pipelineByDay, sumPipeline } from '/js/lib/pipeline.js';
import { EntryList } from '/js/components/entrylist.js';
import { nav } from '/js/app.js';

const pad = (n) => String(n).padStart(2, '0');

function monthOf(dateStr) { return dateStr.slice(0, 7); }

const chunk7 = (cells) => Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));

// weekStart: 0 = Sunday (default), 1 = Monday — from settings.calendar.
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dowLabels = (weekStart) => Array.from({ length: 7 }, (_, i) => DOW[(i + weekStart) % 7]);

function gridFor(yyyyMm, weekStart = 0) {
  const [y, m] = yyyyMm.split('-').map(Number);
  const first = new Date(y, m - 1, 1, 12);
  const startOffset = (first.getDay() - weekStart + 7) % 7;
  const start = new Date(y, m - 1, 1 - startOffset, 12);
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12);
    cells.push({
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      inMonth: d.getMonth() === m - 1,
      weekend: d.getDay() === 0 || d.getDay() === 6,
      dayNum: d.getDate(),
    });
  }
  return cells;
}

function weekFor(dateStr, weekStart = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = (new Date(y, m - 1, d, 12).getDay() - weekStart + 7) % 7;
  const first = addDays(dateStr, -dow);
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
}

// Entries panel under the calendar (2026-07-13 feedback): a single click
// SELECTS a day and shows its entries here — no screen change; double-click
// still opens the dedicated day view. Day/Week/Month/Range scopes anchor on
// the selected day, and Export downloads whatever range is shown.
function SelectedPanel({ selected, settings, openEditor, refreshKey, bumpRefresh, onClose }) {
  const [tim, setTim] = useState(false);
  const [mode, setMode] = useState('day'); // day | week | month | range
  const [customFrom, setCustomFrom] = useState(selected);
  const [customTo, setCustomTo] = useState(selected);
  const weekStart = settings?.calendar?.weekStartsOn === 1 ? 1 : 0; // default Sunday

  const range = mode === 'range'
    ? (customFrom <= customTo ? { from: customFrom, to: customTo } : { from: customTo, to: customFrom })
    : rangeFor(mode, selected, weekStart);

  const { loading, data } = useAsync(
    () => api.get(`/api/entries?from=${range.from}&to=${range.to}`),
    [range.from, range.to, refreshKey]);

  const entries = data || [];
  const total = entries.reduce((a, e) => a + e.total, 0);
  const billable = entries.reduce((a, e) => a + (e.billable ? e.total : 0), 0);

  const title = mode === 'day' ? fmtDateLong(selected)
    : mode === 'week' ? `Week of ${fmtDateLong(range.from)}`
    : mode === 'month' ? (() => {
      const [y, m] = selected.split('-').map(Number);
      return new Date(y, m - 1, 1, 12).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    })()
    : 'Custom range';

  async function exportRange() {
    const r = await api.post('/api/export', { from: range.from, to: range.to });
    if (r.count === 0) {
      emitToast('No finalized entries in this range — finalize first (or use the Export page for drafts).');
      return;
    }
    downloadTimeExport(r, range.from, range.to, tim);
    emitToast(`Exported ${r.count} ${r.count === 1 ? 'entry' : 'entries'}`);
    bumpRefresh();
  }

  return html`
    <div class="panel cal-selected-panel">
      <div class="section-title">
        <h2>${title}</h2>
        <span class="muted small">${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} · ${fmtHours(billable)}h billable · ${fmtHours(total)}h total</span>
        <div class="seg" role="group" aria-label="Panel range">
          ${[['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['range', 'Range']].map(([v, label]) => html`
            <button key=${v} class=${mode === v ? 'on' : ''}
              onClick=${() => {
                if (v === 'range' && mode !== 'range') { setCustomFrom(selected); setCustomTo(selected); }
                setMode(v);
              }}>${label}</button>`)}
        </div>
        ${mode === 'range' ? html`
          <span class="row" style=${{ gap: '4px' }}>
            <input type="date" value=${customFrom} onChange=${(e) => setCustomFrom(e.target.value)} />
            <span class="muted">–</span>
            <input type="date" value=${customTo} onChange=${(e) => setCustomTo(e.target.value)} />
          </span>` : null}
        <div class="spacer" style=${{ flex: 1 }}></div>
        <${TimExportCheckbox} checked=${tim} onChange=${setTim} />
        <button class="btn btn-sm" title="Download finalized entries in view (marks them exported)"
          onClick=${exportRange}><${Icon} name="export" size=${15} /> Export</button>
        <button class="btn btn-sm" title="Open the full day view (also: double-click the day)"
          onClick=${() => nav(`#/day/${selected}`)}><${Icon} name="calendar" size=${15} /> Open day</button>
        <button class="btn btn-ghost btn-sm" title="Close" onClick=${onClose}>✕</button>
      </div>
      ${loading && !data ? html`<${Spinner} />` : html`
        <${EntryList} entries=${entries} openEditor=${openEditor} onChanged=${bumpRefresh}
          settings=${settings} showDate=${mode !== 'day'} />`}
    </div>`;
}

// Status-lens body of one day: what is still to finalize, what is still to
// export, or a check when every hour of the day has gone out.
function PipeDay({ p }) {
  if (!p || p.total === 0) return null;
  const done = p.unfinalized === 0 && p.unexported === 0;
  const pct = (h) => `${(h / p.total) * 100}%`;
  return html`
    ${done ? html`<span class="cal-status good" title="Everything on this day is exported">✓</span>` : null}
    <span class="pipe-lines">
      ${p.unfinalized > 0 ? html`<span class="pipe-line pipe-unfinalized" title="Draft hours — finalize these">
        <strong class="mono">${fmtHours(p.unfinalized)}</strong><span class="pipe-word"> unfinalized</span></span>` : null}
      ${p.unexported > 0 ? html`<span class="pipe-line pipe-unexported" title="Finalized hours not yet exported">
        <strong class="mono">${fmtHours(p.unexported)}</strong><span class="pipe-word"> unexported</span></span>` : null}
      ${done ? html`<span class="pipe-line pipe-exported"><strong class="mono">${fmtHours(p.exported)}</strong><span class="pipe-word"> exported</span></span>` : null}
    </span>
    <span class="cal-split" title=${`${fmtHours(p.unfinalized)} unfinalized / ${fmtHours(p.unexported)} unexported / ${fmtHours(p.exported)} exported`}>
      ${p.unfinalized > 0 ? html`<span class="uf" style=${{ width: pct(p.unfinalized) }}></span>` : null}
      ${p.unexported > 0 ? html`<span class="ux" style=${{ width: pct(p.unexported) }}></span>` : null}
      ${p.exported > 0 ? html`<span class="ex" style=${{ width: pct(p.exported) }}></span>` : null}
    </span>`;
}

export function CalendarView({ settings, openEditor, refreshKey, bumpRefresh }) {
  const [mode, setMode] = useState('month');
  const [anchor, setAnchor] = useState(todayStr());
  const [selected, setSelected] = useState(null);
  // Lens (2026-09-29 feedback): 'hours' = billable/non-billable totals;
  // 'status' = how much of each day is still unfinalized or unexported.
  const [lens, setLensState] = useState(() => {
    try { return localStorage.getItem('tk:calLens') === 'status' ? 'status' : 'hours'; } catch { return 'hours'; }
  });
  const setLens = (v) => { try { localStorage.setItem('tk:calLens', v); } catch { /* per-browser nicety only */ } setLensState(v); };

  const weekStart = settings?.calendar?.weekStartsOn === 1 ? 1 : 0; // default Sunday

  const range = mode === 'month'
    ? { from: gridFor(monthOf(anchor), weekStart)[0].date, to: gridFor(monthOf(anchor), weekStart)[41].date }
    : { from: weekFor(anchor, weekStart)[0], to: weekFor(anchor, weekStart)[6] };

  const { loading, data, error } = useAsync(
    () => api.get(`/api/entries?from=${range.from}&to=${range.to}`),
    [range.from, range.to, refreshKey]);

  if (error) return html`<${ErrorBox} error=${error} />`;

  const byDay = new Map();
  for (const e of data || []) {
    if (!byDay.has(e.date)) byDay.set(e.date, { total: 0, billable: 0, nonbillable: 0, entries: [] });
    const d = byDay.get(e.date);
    d.total += e.total;
    if (e.billable) d.billable += e.total; else d.nonbillable += e.total;
    d.entries.push(e);
  }

  // Billed/total for the whole visible period — month (in-month days only) or
  // week (2026-07-18 feedback: a per-month billed-hours total).
  const inPeriod = mode === 'month'
    ? (d) => monthOf(d) === monthOf(anchor)
    : (() => { const wk = new Set(weekFor(anchor, weekStart)); return (d) => wk.has(d); })();
  const periodTotals = (data || []).reduce((a, e) => {
    if (inPeriod(e.date)) { a.total += e.total; if (e.billable) a.billable += e.total; }
    return a;
  }, { billable: 0, total: 0 });

  const pipe = pipelineByDay(data);
  const periodPipe = sumPipeline([...pipe].filter(([d]) => inPeriod(d)).map(([, p]) => p));

  const target = settings?.targets?.dailyHours || 0;
  const status = lens === 'status';
  const statusFor = (day, info) => {
    if (!target || !info || info.total === 0 || day.weekend) return null;
    const pct = info.total / target;
    if (pct >= 1) return ['good', '✓'];
    if (pct >= 0.5) return ['warning', '◐'];
    return ['serious', '!'];
  };

  const monthLabel = (() => {
    const [y, m] = monthOf(anchor).split('-').map(Number);
    return new Date(y, m - 1, 1, 12).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  })();

  function shift(dir) {
    if (mode === 'month') {
      const [y, m] = monthOf(anchor).split('-').map(Number);
      const d = new Date(y, m - 1 + dir, 1, 12);
      setAnchor(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`);
    } else {
      setAnchor(addDays(anchor, dir * 7));
    }
  }

  // single click selects (entries appear below); double click opens the day
  const pick = (date) => setSelected((cur) => (cur === date ? null : date));

  return html`
    <div class="page-head">
      <button class="btn" onClick=${() => shift(-1)}><${Icon} name="chevronLeft" size=${16} /></button>
      <h1>${mode === 'month' ? monthLabel : `Week of ${weekFor(anchor, weekStart)[0]}`}</h1>
      <button class="btn" onClick=${() => shift(1)}><${Icon} name="chevronRight" size=${16} /></button>
      <button class="btn btn-sm" onClick=${() => { setAnchor(todayStr()); setSelected(todayStr()); }}>Today</button>
      <div class="spacer"></div>
      <div class="row" style=${{ gap: '4px' }}>
        <button class=${'btn btn-sm' + (mode === 'month' ? ' btn-primary' : '')} onClick=${() => setMode('month')}>Month</button>
        <button class=${'btn btn-sm' + (mode === 'week' ? ' btn-primary' : '')} onClick=${() => setMode('week')}>Week</button>
      </div>
      <div class="seg cal-lens" role="group" aria-label="Calendar view">
        <button class=${lens === 'hours' ? 'on' : ''} title="Billable / non-billable hours per day"
          onClick=${() => setLens('hours')}>Hours</button>
        <button class=${status ? 'on' : ''} title="Unfinalized and unexported hours per day"
          onClick=${() => setLens('status')}>Status</button>
      </div>
    </div>
    ${status ? html`
    <div class="meter-legend" style=${{ marginBottom: '10px' }}>
      <span><span class="dot dot-unfinalized"></span>Unfinalized</span>
      <span><span class="dot dot-unexported"></span>Finalized, not exported</span>
      <span><span class="dot dot-exported"></span>Exported</span>
      <span class="muted">Click a day to see its entries below · double-click opens it</span>
      <span class="cal-period-total" style=${{ marginLeft: 'auto' }}>
        <strong class="mono pipe-unfinalized">${fmtHours(periodPipe.unfinalized)}h</strong> unfinalized ·${' '}
        <strong class="mono pipe-unexported">${fmtHours(periodPipe.unexported)}h</strong> unexported this ${mode}
      </span>
    </div>` : html`
    <div class="meter-legend" style=${{ marginBottom: '10px' }}>
      <span><span class="dot dot-billable"></span>Billable</span>
      <span><span class="dot dot-nonbillable"></span>Non-billable</span>
      ${target ? html`<span class="muted">✓ ≥${fmtHours(target)}h · ◐ ≥50% · ! under 50%</span>` : null}
      <span class="muted">Click a day to see its entries below · double-click opens it</span>
      <span class="cal-period-total" style=${{ marginLeft: 'auto' }}>
        <strong class="mono">${fmtHours(periodTotals.billable)}h</strong> billed ·${' '}
        <strong class="mono">${fmtHours(periodTotals.total)}h</strong> total this ${mode}
      </span>
    </div>`}
    ${loading && !data ? html`<${Spinner} />` : mode === 'month' ? html`
      <div class="cal-grid">
        ${dowLabels(weekStart).map((d) => html`<div key=${d} class="cal-dow">${d}</div>`)}
        <div class="cal-dow cal-total-head">Total</div>
        ${chunk7(gridFor(monthOf(anchor), weekStart)).flatMap((week, wi) => [
          ...week.map((cell) => {
            const info = byDay.get(cell.date);
            const hit = statusFor(cell, info);
            const scale = Math.max(target || 0, info ? info.total : 0, 0.1);
            const cellClass = 'cal-day' + (cell.inMonth ? '' : ' other-month') + (cell.weekend ? ' weekend' : '')
              + (cell.date === todayStr() ? ' today' : '') + (cell.date === selected ? ' selected' : '');
            if (status) {
              return html`
                <button key=${cell.date} class=${cellClass}
                  onClick=${() => pick(cell.date)}
                  onDoubleClick=${() => nav(`#/day/${cell.date}`)}>
                  <span class="cal-num">${cell.dayNum}</span>
                  <${PipeDay} p=${pipe.get(cell.date)} />
                </button>`;
            }
            return html`
              <button key=${cell.date} class=${cellClass}
                onClick=${() => pick(cell.date)}
                onDoubleClick=${() => nav(`#/day/${cell.date}`)}>
                <span class="cal-num">${cell.dayNum}</span>
                ${hit ? html`<span class=${'cal-status ' + hit[0]} title=${'vs ' + fmtHours(target) + 'h target'}>${hit[1]}</span>` : null}
                ${info ? html`
                  <span class="cal-hours mono">${fmtHours(info.total)}</span>
                  <span class="cal-split" title=${`${fmtHours(info.billable)} billable / ${fmtHours(info.nonbillable)} non-billable`}>
                    ${info.billable > 0 ? html`<span class="b" style=${{ width: `${(info.billable / scale) * 100}%` }}></span>` : null}
                    ${info.nonbillable > 0 ? html`<span class="nb" style=${{ width: `${(info.nonbillable / scale) * 100}%` }}></span>` : null}
                  </span>` : null}
              </button>`;
          }),
          status ? (() => {
            const wp = sumPipeline(week.map((cell) => pipe.get(cell.date)));
            return html`
              <div key=${'wt' + wi} class="cal-week-total"
                title=${`${fmtHours(wp.unfinalized)} unfinalized / ${fmtHours(wp.unexported)} finalized, not exported this week`}>
                ${wp.unfinalized > 0 ? html`<span class="cal-wt-b mono pipe-unfinalized">${fmtHours(wp.unfinalized)}</span>` : null}
                ${wp.unexported > 0 ? html`<span class="cal-wt-nb mono pipe-unexported">${fmtHours(wp.unexported)}</span>` : null}
                ${wp.total > 0 && wp.unfinalized === 0 && wp.unexported === 0
                  ? html`<span class="pipe-done" title="Everything this week is exported">✓</span>` : null}
              </div>`;
          })() : (() => {
            const wk = week.reduce((a, cell) => {
              const info = byDay.get(cell.date);
              if (info) { a.billable += info.billable; a.nonbillable += info.nonbillable; }
              return a;
            }, { billable: 0, nonbillable: 0 });
            const wtotal = wk.billable + wk.nonbillable;
            return html`
              <div key=${'wt' + wi} class="cal-week-total"
                title=${`${fmtHours(wk.billable)} billable / ${fmtHours(wk.nonbillable)} non-billable this week`}>
                ${wtotal > 0 ? html`
                  <span class="cal-wt-b mono">${fmtHours(wk.billable)}</span>
                  ${wk.nonbillable > 0 ? html`<span class="cal-wt-nb mono">${fmtHours(wk.nonbillable)}</span>` : null}` : null}
              </div>`;
          })(),
        ])}
      </div>` : html`
      <div class="week-strip">
        ${weekFor(anchor, weekStart).map((day) => {
          const info = byDay.get(day);
          return html`
            <div key=${day} class=${'week-col' + (day === selected ? ' selected' : '')}>
              <div class="col-head">
                <button class="week-day-btn" title="Click: entries below · double-click: open day"
                  onClick=${() => pick(day)} onDoubleClick=${() => nav(`#/day/${day}`)}>${day.slice(5)}</button>
                <span class="mono muted">${info ? fmtHours(info.total) : ''}</span>
              </div>
              ${status ? html`<${PipeDay} p=${pipe.get(day)} />` : null}
              ${(info?.entries || []).map((e) => html`
                <div key=${e.id} class="week-entry" title=${e.narrative}
                  onClick=${() => openEditor({ id: e.id })}>
                  <span class="mono">${fmtHours(e.total)}</span> ${e.cm ? e.cm.short_name : 'No matter yet'}
                </div>`)}
            </div>`;
        })}
      </div>`}
    ${selected ? html`
      <${SelectedPanel} selected=${selected} settings=${settings} openEditor=${openEditor}
        refreshKey=${refreshKey} bumpRefresh=${bumpRefresh} onClose=${() => setSelected(null)} />` : null}
  `;
}
