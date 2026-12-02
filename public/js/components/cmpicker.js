import { api } from '/js/api.js';
import {
  html, useState, useEffect, useRef, Field, Modal, emitToast, clientLabel,
} from '/js/ui.js';
import { extractCmDigits } from '/js/lib/cmparse.js';

// Six digits per part, or the "$1" placeholder (the "Pending" matter is
// "$1-$1"). Mirrors server/lib/cmNumber.js.
const SIX_RE = /^(?:\d{6}|\$1)$/;
const CM_RE = /^(?:\d{6}|\$1)-(?:\d{6}|\$1)$/;

// Type-ahead Client/Matter picker. value = cm object or null.
// onChange(cm). allowCreate shows a "New client/matter…" row.
// Search is one unified fuzzy query over client name/number + matter
// name/number (ranked server-side by /api/cms/picker).
// alsoCreateTimer: a freshly quick-added matter gets its own grouped timer
// too (2026-09-14 feedback), UNLESS this picker is already embedded in a
// "new timer" form (timergrid.js) — that form has its own Group field for
// the timer it is about to create, so a second one here would be redundant.
export function CmPicker({
  value, onChange, autoFocus, allowCreate = true, alsoCreateTimer = true,
  placeholder = 'Search client or matter…',
}) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [hover, setHover] = useState(0);
  const [creating, setCreating] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    api.get(`/api/cms/picker?q=${encodeURIComponent(q)}`)
      .then((rows) => { if (alive) { setItems(rows); setHover(0); } })
      .catch(() => {});
    return () => { alive = false; };
  }, [q, open]);

  useEffect(() => {
    const onDoc = (e) => {
      if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  function pick(cm) {
    onChange(cm);
    setOpen(false);
    setQ('');
  }

  function onKey(e) {
    if (!open) return;
    const max = items.length - 1 + (allowCreate ? 1 : 0);
    if (e.key === 'ArrowDown') { e.preventDefault(); setHover((h) => Math.min(h + 1, max)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHover((h) => Math.max(h - 1, 0)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (hover < items.length) pick(items[hover]);
      else if (allowCreate) setCreating(true);
    } else if (e.key === 'Escape') { setOpen(false); }
  }

  const favorites = items.filter((c) => c.favorite);
  const rest = items.filter((c) => !c.favorite);

  // Hierarchy shown per row: client (name, or number while unnamed) › matter.
  const renderItem = (cm, idx) => html`
    <div key=${cm.id} class=${'cmpicker-item' + (hover === idx ? ' hover' : '')}
      onMouseEnter=${() => setHover(idx)} onMouseDown=${(e) => { e.preventDefault(); pick(cm); }}>
      ${cm.favorite ? html`<span title="Favorite">★</span>` : null}
      ${clientLabel(cm) ? html`<span class="client" title=${clientLabel(cm)}>${clientLabel(cm)} ›</span>` : null}
      <span class="name">${cm.short_name || '(unnamed)'}</span>
      <span class="num">${cm.cm_number}</span>
    </div>`;

  return html`
    <div class="cmpicker" ref=${boxRef}>
      ${value && !open ? html`
        <div class="row" style=${{ flexWrap: 'nowrap' }}>
          <button type="button" class="btn" style=${{ flex: 1, justifyContent: 'space-between', overflow: 'hidden' }}
            onClick=${() => setOpen(true)} title="Change CM">
            <span style=${{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              ${value.favorite ? '★ ' : ''}${value.short_name || '(unnamed)'}
            </span>
            <span class="muted mono small">${value.cm_number}</span>
          </button>
        </div>` : html`
        <input type="search" value=${q} placeholder=${placeholder} autoFocus=${autoFocus}
          onFocus=${() => setOpen(true)}
          onInput=${(e) => { setQ(e.target.value); setOpen(true); }}
          onKeyDown=${onKey} />`}
      ${open ? html`
        <div class="cmpicker-menu">
          ${favorites.length ? html`<div class="cmpicker-section">Favorites</div>` : null}
          ${favorites.map((cm) => renderItem(cm, items.indexOf(cm)))}
          ${favorites.length && rest.length ? html`<div class="cmpicker-section">Recent & all</div>` : null}
          ${rest.map((cm) => renderItem(cm, items.indexOf(cm)))}
          ${items.length === 0 ? html`<div class="cmpicker-item muted">No matches</div>` : null}
          ${allowCreate ? html`
            <div class=${'cmpicker-item' + (hover === items.length ? ' hover' : '')}
              onMouseEnter=${() => setHover(items.length)}
              onMouseDown=${(e) => { e.preventDefault(); setCreating(true); }}>
              <span class="name" style=${{ color: 'var(--accent)' }}>＋ New client/matter…</span>
            </div>` : null}
        </div>` : null}
      ${creating ? html`
        <${NewCmModal} initialQ=${q} alsoCreateTimer=${alsoCreateTimer}
          onCreated=${(cm) => { setCreating(false); pick(cm); }}
          onClose=${() => setCreating(false)} />` : null}
    </div>`;
}

// Kept export name/props: edit mode is unchanged; create mode is the new
// client→matter path (spec §3.4).
export function NewCmModal(props) {
  return props.existing
    ? html`<${EditCmModal} ...${props} />`
    : html`<${CreateMatterModal} ...${props} />`;
}

// ---------- edit (unchanged behavior from the old modal) ----------

function EditCmModal({ existing, onCreated, onClose }) {
  const [num, setNum] = useState(existing.cm_number);
  const [name, setName] = useState(existing.short_name);
  // Client name lives on the shared clients row, not the matter — only
  // offer it here when this row actually carries a client_id to PATCH.
  const hasClient = existing.client_id != null;
  const [clientName, setClientName] = useState(existing.client_name || '');
  const [taskBilling, setTaskBilling] = useState(existing.client_task_billing ?? 1);
  const [siteCodes, setSiteCodes] = useState(!!existing.client_site_code_prefix);
  const [fixedFee, setFixedFee] = useState(!!existing.fixed_fee);
  const [billable, setBillable] = useState(!!existing.billable);
  const [favorite, setFavorite] = useState(!!existing.favorite);
  const [error, setError] = useState(null);

  const valid = CM_RE.test(num);

  async function save(e) {
    e.preventDefault();
    setError(null);
    try {
      const body = {
        cm_number: num, short_name: name, billable: billable ? 1 : 0, favorite: favorite ? 1 : 0,
        fixed_fee: fixedFee ? 1 : 0,
      };
      const cm = await api.patch(`/api/cms/${existing.id}`, body);
      const trimmedClientName = clientName.trim();
      if (hasClient && trimmedClientName !== (existing.client_name || '')) {
        await api.patch(`/api/clients/${existing.client_id}`, { name: trimmedClientName });
      }
      if (hasClient && (taskBilling ? 1 : 0) !== (existing.client_task_billing ?? 1)) {
        await api.patch(`/api/clients/${existing.client_id}`, { task_billing: taskBilling ? 1 : 0 });
      }
      if (hasClient && siteCodes !== !!existing.client_site_code_prefix) {
        await api.patch(`/api/clients/${existing.client_id}`, { site_code_prefix: siteCodes ? 1 : 0 });
      }
      emitToast('CM updated');
      onCreated(cm);
    } catch (err) {
      setError(err.message);
    }
  }

  return html`
    <${Modal} title="Edit client/matter" onClose=${onClose}>
      <form onSubmit=${save} class="grid">
        <${Field} label="CM number" hint="Format: 123456-123456">
          <input type="text" value=${num} maxLength=${13}
            onInput=${(e) => setNum(e.target.value.replace(/[^\d-]/g, ''))} />
        <//>
        ${hasClient ? html`
          <${Field} label="Client name" hint=${`Shared by every matter under client ${existing.client_number}`}>
            <input type="text" value=${clientName} placeholder="e.g. Meridian"
              onInput=${(e) => setClientName(e.target.value)} />
          <//>` : null}
        ${hasClient ? html`
          <label class="checkbox-row">
            <input type="checkbox" checked=${taskBilling} onChange=${(e) => setTaskBilling(e.target.checked)} />
            Task billing — narratives get per-task allocations like "(0.5)"
          </label>` : null}
        ${hasClient ? html`
          <label class="checkbox-row">
            <input type="checkbox" data-cm-site-codes checked=${siteCodes} onChange=${(e) => setSiteCodes(e.target.checked)} />
            Site-code narratives — new narratives start with the site code from the short name, like "(ABC02)"
          </label>` : null}
        <${Field} label="Short name" hint="Your own shorthand — searchable">
          <input type="text" value=${name} onInput=${(e) => setName(e.target.value)} />
        <//>
        <label class="checkbox-row">
          <input type="checkbox" checked=${billable} onChange=${(e) => setBillable(e.target.checked)} />
          Billable by default
        </label>
        <label class="checkbox-row">
          <input type="checkbox" data-cm-fixed-fee checked=${fixedFee} onChange=${(e) => setFixedFee(e.target.checked)} />
          Fixed fee${siteCodes ? html`<span class="muted small"> · the narrative prefix carries the short name's descriptor, like "(ABC89 - Water Agreement)"</span>` : null}
        </label>
        <label class="checkbox-row">
          <input type="checkbox" checked=${favorite} onChange=${(e) => setFavorite(e.target.checked)} />
          Pin as favorite
        </label>
        ${error ? html`<div class="error-box">${error}</div>` : null}
        <div class="row-end">
          <button type="button" class="btn" onClick=${onClose}>Cancel</button>
          <button class="btn btn-primary" disabled=${!valid}>Save</button>
        </div>
      </form>
    <//>`;
}

// ---------- create: client → matter path ----------

function CreateMatterModal({ initialQ = '', alsoCreateTimer = true, onCreated, onClose }) {
  // A pasted CM# may arrive bare or buried in a whole paragraph (2026-09-14
  // feedback) — extractCmDigits finds the 6+6 digit pair without grabbing
  // stray digits (a date, a ZIP) elsewhere in the text.
  const cmMatch = extractCmDigits(initialQ);
  const [clients, setClients] = useState([]);
  const [groups, setGroups] = useState([]);
  const [clientQ, setClientQ] = useState(cmMatch ? cmMatch.clientNumber : '');
  const [picked, setPicked] = useState(null); // existing client chosen from the list
  const [clientName, setClientName] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [matterNum, setMatterNum] = useState(cmMatch ? cmMatch.matterNumber : '');
  const [name, setName] = useState(cmMatch ? '' : initialQ);
  const [billable, setBillable] = useState(true);
  const [favorite, setFavorite] = useState(false);
  // New clients start block-billed: task lines are the exception, so a matter
  // created in a hurry must not silently demand them at finalize time.
  const [taskBilling, setTaskBilling] = useState(false);
  const [siteCodes, setSiteCodes] = useState(false);
  const [fixedFee, setFixedFee] = useState(false);
  const [wantNew, setWantNew] = useState(false); // explicit "＋ New client…" mode
  const [groupId, setGroupId] = useState('');
  const [error, setError] = useState(null);

  useEffect(() => { api.get('/api/clients').then(setClients).catch(() => {}); }, []);
  useEffect(() => {
    if (alsoCreateTimer) api.get('/api/timer-groups').then(setGroups).catch(() => {});
  }, [alsoCreateTimer]);

  const ql = clientQ.trim().toLowerCase();
  const matches = (ql
    ? clients.filter((c) => c.client_number.includes(ql) || (c.name || '').toLowerCase().includes(ql))
    : clients).slice(0, 8);
  const exact = clients.find((c) => c.client_number === clientQ.trim()) || null;
  const effective = picked || exact; // existing client this matter will join
  const newNumber = !effective && SIX_RE.test(clientQ.trim()) ? clientQ.trim() : null;
  const clientNumber = effective ? effective.client_number : newNumber;
  const needsName = !!newNumber || (effective && !effective.name);
  // Brand-new client: name and number are entered together, as a locked pair.
  const valid = !!clientNumber && SIX_RE.test(matterNum.trim())
    && (!newNumber || clientName.trim() !== '');
  const qt = clientQ.trim();
  const qIsText = qt !== '' && !/^[\d\s-]+$/.test(qt) && !SIX_RE.test(qt);

  // Show the existing client's own setting once one is chosen, so the checkbox
  // never claims a matter is block-billed when its client is task-billed.
  useEffect(() => {
    if (effective) {
      setTaskBilling(!!effective.task_billing);
      setSiteCodes(!!effective.site_code_prefix);
    }
  }, [effective ? effective.id : null]);

  function startNewClient() {
    if (qIsText) { setClientName(qt); setClientQ(''); }
    setWantNew(true);
    setListOpen(false);
  }

  async function save(e) {
    e.preventDefault();
    setError(null);
    try {
      const body = {
        cm_number: `${clientNumber}-${matterNum.trim()}`,
        short_name: name, billable: billable ? 1 : 0, favorite: favorite ? 1 : 0,
        fixed_fee: fixedFee ? 1 : 0,
      };
      if (needsName && clientName.trim()) body.client_name = clientName.trim();
      body.client_task_billing = taskBilling ? 1 : 0;
      body.client_site_code_prefix = siteCodes ? 1 : 0;
      const cm = await api.post('/api/cms', body);
      // The server only honors client_task_billing for a client it just
      // created; an existing client takes a deliberate PATCH instead.
      if (effective && (taskBilling ? 1 : 0) !== (effective.task_billing ?? 1)) {
        await api.patch(`/api/clients/${effective.id}`, { task_billing: taskBilling ? 1 : 0 });
        cm.client_task_billing = taskBilling ? 1 : 0;
      }
      if (effective && siteCodes !== !!effective.site_code_prefix) {
        await api.patch(`/api/clients/${effective.id}`, { site_code_prefix: siteCodes ? 1 : 0 });
        // the prefix depends on the client flag, so re-read the finished record
        Object.assign(cm, await api.get(`/api/cms/${cm.id}`));
      }
      emitToast(`CM ${cm.cm_number} created`);
      if (alsoCreateTimer) {
        // The matter already exists at this point — a failed timer creation
        // (e.g. a stale group) is a secondary problem, not a reason to undo
        // the matter or block onCreated.
        try {
          await api.post('/api/timers', {
            name: name.trim() || cm.cm_number,
            cm_id: cm.id,
            group_id: groupId === '' ? null : Number(groupId),
          });
          emitToast(`Timer added${groupId !== '' ? ` to ${groups.find((g) => g.id === Number(groupId))?.name || 'group'}` : ''}`);
        } catch (timerErr) {
          emitToast(`Matter created, but the timer could not be added: ${timerErr.message}`, { error: true });
        }
      }
      onCreated(cm);
    } catch (err) {
      setError(err.message);
    }
  }

  return html`
    <${Modal} title="New client/matter" onClose=${onClose}>
      <form onSubmit=${save} class="grid">
        <${Field} label="Client number" hint=${effective
          ? `Existing client ${effective.client_number}${effective.name ? '' : ' (unnamed)'}`
          : newNumber ? `New client ${newNumber} — created together with this matter`
          : wantNew ? 'Now type the 6-digit client number'
          : 'Type the 6-digit number, type a name to search existing clients, or paste the CM# — even pasted into a whole paragraph, it gets pulled out and fills this and the matter number below'}>
          ${picked ? html`
            <button type="button" class="btn" style=${{ justifyContent: 'space-between' }} title="Change client"
              onClick=${() => { setPicked(null); setClientQ(''); setListOpen(true); }}>
              <span>${clientLabel(picked)}</span>
              <span class="muted mono small">${picked.client_number}</span>
            </button>` : html`
            <div class="cmpicker">
              <input type="search" data-nc-client value=${clientQ} autoFocus
                placeholder=${wantNew ? '6-digit client number' : 'e.g. 100004 — or paste the CM#, even from a paragraph'}
                onFocus=${() => setListOpen(true)}
                onInput=${(e) => {
                  // A paste (bare CM# or a whole paragraph with one buried in
                  // it) fills both number fields at once; anything else is a
                  // normal keystroke — number or name search, unchanged.
                  const v = e.target.value;
                  const pasted = extractCmDigits(v);
                  if (pasted) {
                    setClientQ(pasted.clientNumber);
                    setMatterNum(pasted.matterNumber);
                    setListOpen(false);
                  } else {
                    setClientQ(v);
                    setListOpen(true);
                  }
                }}
                onBlur=${() => setTimeout(() => setListOpen(false), 150)} />
              ${listOpen && !exact && (matches.length > 0 || qt !== '') ? html`
                <div class="cmpicker-menu">
                  ${matches.map((c) => html`
                    <div key=${c.id} class="cmpicker-item"
                      onMouseDown=${(ev) => { ev.preventDefault(); setPicked(c); setListOpen(false); }}>
                      <span class="name">${clientLabel(c)}</span>
                      <span class="num">${c.client_number} · ${c.matter_count} matter${c.matter_count === 1 ? '' : 's'}</span>
                    </div>`)}
                  ${!wantNew ? html`
                    <div class="cmpicker-item" onMouseDown=${(ev) => { ev.preventDefault(); startNewClient(); }}>
                      <span class="name" style=${{ color: 'var(--accent)' }}>
                        ＋ New client${qIsText ? ` “${qt}”` : ''}…</span>
                    </div>` : null}
                </div>` : null}
            </div>`}
        <//>
        ${needsName || wantNew ? html`
          <${Field} label="Client name"
            hint=${newNumber || wantNew
              ? 'Required — saved together with the client number'
              : 'Optional — shown instead of the bare number everywhere'}>
            <input type="text" data-nc-client-name value=${clientName} placeholder="e.g. Meridian"
              onInput=${(e) => setClientName(e.target.value)} />
          <//>` : null}
        <${Field} label="Matter number" hint="6 digits">
          <input type="text" data-nc-matter value=${matterNum} placeholder="000012" maxLength=${6}
            onInput=${(e) => setMatterNum(e.target.value.replace(/\D/g, ''))} />
        <//>
        <${Field} label="Short name" hint="Your own shorthand — searchable">
          <input type="text" data-nc-name value=${name} onInput=${(e) => setName(e.target.value)} />
        <//>
        <label class="checkbox-row">
          <input type="checkbox" checked=${billable} onChange=${(e) => setBillable(e.target.checked)} />
          Billable by default
        </label>
        <label class="checkbox-row">
          <input type="checkbox" data-nc-task-billing checked=${taskBilling}
            onChange=${(e) => setTaskBilling(e.target.checked)} />
          Task billing — this client needs task lines and allocations like "(0.5)"
          ${effective ? html`<span class="muted small"> · applies to every matter under ${effective.client_number}</span>` : null}
        </label>
        <label class="checkbox-row">
          <input type="checkbox" data-nc-site-codes checked=${siteCodes}
            onChange=${(e) => setSiteCodes(e.target.checked)} />
          Site-code narratives — new narratives start with the site code from the short name, like "(ABC02)"
          ${effective ? html`<span class="muted small"> · applies to every matter under ${effective.client_number}</span>` : null}
        </label>
        <label class="checkbox-row">
          <input type="checkbox" data-nc-fixed-fee checked=${fixedFee}
            onChange=${(e) => setFixedFee(e.target.checked)} />
          Fixed fee${siteCodes ? html`<span class="muted small"> · the narrative prefix carries the short name's descriptor, like "(ABC89 - Water Agreement)"</span>` : null}
        </label>
        <label class="checkbox-row">
          <input type="checkbox" checked=${favorite} onChange=${(e) => setFavorite(e.target.checked)} />
          Pin as favorite
        </label>
        ${alsoCreateTimer ? html`
          <${Field} label="Timer group" hint="Also creates a timer for this matter, in this group">
            <select data-nc-timer-group value=${groupId} onChange=${(e) => setGroupId(e.target.value)}>
              <option value="">Ungrouped</option>
              ${groups.map((g) => html`<option key=${g.id} value=${g.id}>${g.name}</option>`)}
            </select>
          <//>` : null}
        ${error ? html`<div class="error-box">${error}</div>` : null}
        <div class="row-end">
          <button type="button" class="btn" onClick=${onClose}>Cancel</button>
          <button class="btn btn-primary" disabled=${!valid}>Create matter</button>
        </div>
      </form>
    <//>`;
}
