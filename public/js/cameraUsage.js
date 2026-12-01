/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - VIDEO NADZOR: KORIŠĆENJE KAMERA
 * Ko je gledao koje kamere, koliko dugo i na koji način (pojedinačno / monitoring tab / snimci / lista).
 * Pregledi: Pregled, Po korisniku, Po kameri, Dnevnik sesija + traka „Uživo“ (ko trenutno šta gleda).
 * Podaci dolaze iz /api/usage (dostupno samo uz stavku „Korišćenje kamera“).
 * ==========================================================================
 */
(function () {
  'use strict';

  const API = '/api/usage';
  const MODES = [['single', 'Pojedinačno'], ['tab', 'Monitoring tab'], ['playback', 'Snimci'], ['list', 'Lista kamera']];
  const MODE_LABEL = { single: 'Pojedinačno', tab: 'Tab', playback: 'Snimci', list: 'Lista' };
  const LIVE_MS = 10000;
  const PAGE = 100;

  const S = {
    ready: false,
    view: 'overview',
    f: { period: '7', from: '', to: '', modes: new Set(['single', 'tab', 'playback']), location: '', recorder: '', minSec: 3 },
    meta: null,
    cams: null,                    // sve kamere (za predloge i pregled po kameri)
    sel: { users: [], cameras: [] }, // izabrane stavke (pilule)
    open: new Set(),
    sessions: { items: [], total: 0 },
    live: { users: 0, cameras: 0, sessions: [], group: 'user', q: '' },
    liveTimer: null,
    pending: 0
  };
  const sugState = {};

  /* ------------------------------ pomoćne ------------------------------ */
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const notify = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t || 'info'); };
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };
  const norm = (s) => (window.UniSearch && window.UniSearch.norm ? window.UniSearch.norm(s) : String(s || '').toLowerCase());
  const tokens = (q) => (window.UniSearch && window.UniSearch.tokens ? window.UniSearch.tokens(q) : String(q || '').toLowerCase().split(/\s+/).filter(Boolean));

  function fmtDur(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 60) return `${sec} s`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h === 0) return `${m} min${sec % 60 ? ' ' + (sec % 60) + ' s' : ''}`;
    return `${h} h ${String(m).padStart(2, '0')} min`;
  }
  const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('sr-RS') : '—');
  const fmtHm = (iso) => (iso ? new Date(iso).toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  async function api(url, method, body) {
    const res = await fetch(url, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* nije JSON */ }
    if (!res.ok || (data && data.success === false)) throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    return data || {};
  }

  /* ------------------------------ filteri ------------------------------ */
  function resolvePeriod() {
    const f = S.f;
    const today = new Date();
    const shift = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return ymd(d); };
    if (f.period === 'today') return { from: ymd(today), to: ymd(today) };
    if (f.period === 'yesterday') return { from: shift(1), to: shift(1) };
    if (f.period === 'custom') return { from: f.from || ymd(today), to: f.to || ymd(today) };
    const n = Math.max(1, parseInt(f.period, 10) || 7);
    return { from: shift(n - 1), to: ymd(today) };
  }

  function queryString(extra, opts) {
    const o = opts || {};
    const p = resolvePeriod();
    const q = new URLSearchParams();
    q.set('from', p.from);
    q.set('to', p.to);
    q.set('modes', [...S.f.modes].join(','));
    q.set('minSec', String(S.f.minSec));
    if (S.f.location) q.set('location', S.f.location);
    if (S.f.recorder) q.set('recorder', S.f.recorder);
    if (!o.noSel) {
      if (S.sel.users.length) q.set('users', S.sel.users.map(s => s.key).join(','));
      if (S.sel.cameras.length) q.set('cameras', S.sel.cameras.map(s => s.key).join(','));
    }
    Object.entries(extra || {}).forEach(([k, v]) => q.set(k, v));
    return q.toString();
  }

  function filterTexts() {
    const p = resolvePeriod();
    const out = [`Period: ${p.from === p.to ? p.from : p.from + ' – ' + p.to}`];
    out.push(`Način: ${MODES.filter(m => S.f.modes.has(m[0])).map(m => m[1]).join(', ')}`);
    if (S.f.location) out.push(`Lokacija: ${S.f.location}`);
    if (S.f.recorder) out.push(`Snimač: ${S.f.recorder}`);
    if (S.f.minSec > 0) out.push(`Sesije od ${S.f.minSec} s`);
    if (S.sel.users.length) out.push(`Korisnici: ${S.sel.users.map(s => s.label).join(', ')}`);
    if (S.sel.cameras.length) out.push(`Kamere: ${S.sel.cameras.map(s => s.label).join(', ')}`);
    return out;
  }

  /* ------------------------------ ljuska ------------------------------ */
  function shell() {
    const root = $('cu-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = `
      <button type="button" class="cu-live" id="cu-live" title="Klik: ko trenutno šta gleda">
        <span class="cu-live-dot"></span>
        <span class="cu-live-text" id="cu-live-text">Uživo: učitavanje...</span>
        <span class="cu-live-more">Prikaži ko gleda <i data-lucide="chevron-right"></i></span>
      </button>

      <div class="network-filters-toolbar cu-filters" id="cu-filters">
        <div class="model-filter-dropdown-wrap" style="min-width: 160px;"><i data-lucide="calendar" class="model-filter-icon"></i>
          <select id="cu-period" class="model-filter-select" aria-label="Period">
            <option value="today">Danas</option><option value="yesterday">Juče</option>
            <option value="7" selected>Poslednjih 7 dana</option><option value="30">Poslednjih 30 dana</option>
            <option value="90">Poslednjih 90 dana</option><option value="custom">Od – do...</option>
          </select>
        </div>
        <span class="cu-custom" id="cu-custom" style="display:none;">
          <input type="date" id="cu-from" class="glass-input cu-date"> <span>–</span> <input type="date" id="cu-to" class="glass-input cu-date">
        </span>
        <div class="cu-modes" id="cu-modes" title="Koji načini gledanja se računaju">
          ${MODES.map(m => `<button type="button" class="cu-mode ${S.f.modes.has(m[0]) ? 'on' : ''}" data-mode="${m[0]}">${m[1]}</button>`).join('')}
        </div>
        <div class="model-filter-dropdown-wrap" style="min-width: 170px;"><i data-lucide="map-pin" class="model-filter-icon"></i>
          <select id="cu-location" class="model-filter-select" aria-label="Lokacija"><option value="">Sve lokacije</option></select>
        </div>
        <div class="model-filter-dropdown-wrap" style="min-width: 170px;"><i data-lucide="hard-drive" class="model-filter-icon"></i>
          <select id="cu-recorder" class="model-filter-select" aria-label="Snimač"><option value="">Svi snimači</option></select>
        </div>
        <div class="model-filter-dropdown-wrap" style="min-width: 150px;"><i data-lucide="timer" class="model-filter-icon"></i>
          <select id="cu-minsec" class="model-filter-select" aria-label="Najkraća sesija">
            <option value="0">Sve sesije</option><option value="3" selected>Sesije od 3 s</option><option value="10">Sesije od 10 s</option>
            <option value="30">Sesije od 30 s</option><option value="60">Sesije od 1 min</option>
          </select>
        </div>
      </div>

      <div class="eq-category-pills-bar" id="cu-pills" style="margin: 14px 0 4px;">
        <button type="button" class="eq-pill-btn active" data-cu-view="overview"><i data-lucide="layout-dashboard"></i><span>Pregled</span></button>
        <button type="button" class="eq-pill-btn" data-cu-view="users"><i data-lucide="users"></i><span>Po korisniku</span></button>
        <button type="button" class="eq-pill-btn" data-cu-view="cameras"><i data-lucide="cctv"></i><span>Po kameri</span></button>
        <button type="button" class="eq-pill-btn" data-cu-view="sessions"><i data-lucide="list"></i><span>Dnevnik sesija</span></button>
      </div>

      <div id="cu-tools" class="network-filters-toolbar" style="margin-top: 10px; flex-wrap: wrap;"></div>
      <div id="cu-body" class="cu-body"></div>
      <div class="ar-hint" id="cu-note" style="margin-top: 10px;"></div>
    `;
    bind(root);
    icons();
  }

  function bind(root) {
    root.addEventListener('click', (e) => {
      if (e.target.closest('#cu-live')) return openLive();
      const pill = e.target.closest('[data-cu-view]');
      if (pill) return setView(pill.getAttribute('data-cu-view'));
      const mode = e.target.closest('[data-mode]');
      if (mode) {
        const m = mode.getAttribute('data-mode');
        if (S.f.modes.has(m)) { if (S.f.modes.size > 1) S.f.modes.delete(m); } else S.f.modes.add(m);
        mode.classList.toggle('on', S.f.modes.has(m));
        return refresh();
      }
      const tog = e.target.closest('[data-cu-toggle]');
      if (tog) return toggleRow(tog.getAttribute('data-cu-toggle'));
      const chipX = e.target.closest('[data-cu-chip-x]');
      if (chipX) return removeChip(chipX.getAttribute('data-cu-chip-x'), chipX.getAttribute('data-cu-kind'));
      const pick = e.target.closest('[data-cu-pick]');
      if (pick) return;
      if (e.target.closest('[data-cu-reset]')) return resetSel();
      if (e.target.closest('[data-cu-export]')) return exportExcel();
      if (e.target.closest('[data-cu-more]')) return loadSessions(false);
      if (e.target.closest('[data-cu-nover]')) { S.cuNever = !S.cuNever; return render(); }
      const box = e.target.closest('.cu-search');
      if (box) { const i = box.querySelector('input'); if (i) i.focus(); }
    });
    root.addEventListener('mousedown', (e) => {
      const it = e.target.closest('[data-cu-pick]');
      if (it) { e.preventDefault(); pickSuggestion(parseInt(it.getAttribute('data-cu-pick'), 10)); }
    });
    root.addEventListener('change', (e) => {
      const id = e.target.id;
      if (id === 'cu-period') { S.f.period = e.target.value; $('cu-custom').style.display = S.f.period === 'custom' ? '' : 'none'; return refresh(); }
      if (id === 'cu-from') { S.f.from = e.target.value; return refresh(); }
      if (id === 'cu-to') { S.f.to = e.target.value; return refresh(); }
      if (id === 'cu-location') { S.f.location = e.target.value; return refresh(); }
      if (id === 'cu-recorder') { S.f.recorder = e.target.value; return refresh(); }
      if (id === 'cu-minsec') { S.f.minSec = parseInt(e.target.value, 10) || 0; return refresh(); }
    });
    root.addEventListener('input', (e) => {
      if (e.target.id === 'cu-q') { sugState.q = e.target.value; clearTimeout(sugState.t); sugState.t = setTimeout(suggest, 100); }
    });
    root.addEventListener('keydown', (e) => {
      if (e.target.id !== 'cu-q') return;
      const sg = sugState;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && sg.items && sg.items.length) {
        e.preventDefault();
        sg.active = (sg.active + (e.key === 'ArrowDown' ? 1 : -1) + sg.items.length) % sg.items.length;
        drawSuggest();
      } else if ((e.key === 'Enter' || e.key === ';' || e.key === ',') && sg.q && sg.items && sg.items.length) {
        e.preventDefault();
        pickSuggestion(Math.max(sg.active, 0));
      } else if (e.key === 'Escape') {
        closeSuggest();
      } else if (e.key === 'Backspace' && !e.target.value) {
        const kind = chipKinds()[0];
        const list = S.sel[kind === 'cameras' && S.view === 'sessions' && S.sel.cameras.length ? 'cameras' : kind];
        if (list && list.length) { list.pop(); renderChips(); refresh(); }
      }
    });
    root.addEventListener('focusout', (e) => { if (e.target.id === 'cu-q') setTimeout(closeSuggest, 150); });
    root.addEventListener('focusin', (e) => { if (e.target.id === 'cu-q' && sugState.q) suggest(); });
  }

  /* ------------------------------ pilule i predlozi ------------------------------ */
  const chipKinds = () => (S.view === 'users' ? ['users'] : S.view === 'cameras' ? ['cameras'] : S.view === 'sessions' ? ['users', 'cameras'] : []);

  function toolsHtml() {
    const kinds = chipKinds();
    if (!kinds.length) return '';
    const hint = S.view === 'users' ? 'Kucajte ime i prezime i izaberite korisnika iz liste...'
      : S.view === 'cameras' ? 'Kucajte kameru, IP ili lokaciju i izaberite iz liste...'
        : 'Izaberite korisnike i/ili kamere kucajući ime ili naziv kamere...';
    return `
      <div class="cu-search" id="cu-box">
        <i data-lucide="search" class="cu-search-icon"></i>
        <div class="cu-chips" id="cu-chips"></div>
        <input type="text" id="cu-q" class="cu-search-input" placeholder="${esc(hint)}" autocomplete="off" spellcheck="false">
        <div class="cu-suggest" id="cu-sug" style="display:none;"></div>
      </div>
      <button class="btn-dark-outline-sm" type="button" data-cu-reset title="Ukloni izabrane stavke"><i data-lucide="filter-x"></i><span>Poništi</span></button>
      ${S.view === 'cameras' ? `<button class="btn-dark-outline-sm ${S.cuNever ? 'is-active' : ''}" type="button" data-cu-nover title="Samo kamere koje niko nije gledao u periodu"><i data-lucide="eye-off"></i><span>Nikad gledane</span></button>` : ''}
      <button class="btn-yellow-solid-sm" type="button" data-cu-export title="Izvezi trenutni prikaz u Excel"><i data-lucide="file-spreadsheet"></i><span>Izvezi u Excel</span></button>`;
  }

  function renderChips() {
    const host = $('cu-chips');
    if (!host) return;
    host.innerHTML = chipKinds().flatMap(kind => S.sel[kind].map(s => `
      <span class="cu-chip" title="${esc(s.label)}"><i data-lucide="${kind === 'users' ? 'user' : 'camera'}"></i><span>${esc(s.label)}</span>
      <button type="button" data-cu-chip-x="${esc(s.key)}" data-cu-kind="${kind}" aria-label="Ukloni ${esc(s.label)}">×</button></span>`)).join('');
    icons();
  }

  function removeChip(key, kind) {
    S.sel[kind] = S.sel[kind].filter(s => s.key !== key);
    renderChips();
    refresh();
  }

  function resetSel() {
    S.sel = { users: [], cameras: [] };
    S.cuNever = false;
    renderChips();
    refresh();
  }

  function candidates() {
    const out = [];
    const kinds = chipKinds();
    if (kinds.includes('users') && S.meta) {
      S.meta.users.forEach(u => out.push({ kind: 'users', key: u.key, label: u.name || u.email || u.key, sub: u.email || '', blob: norm(u.name || u.email || u.key) }));
    }
    if (kinds.includes('cameras') && S.cams) {
      S.cams.forEach(c => out.push({ kind: 'cameras', key: c.id, label: c.name, sub: `${c.ip} · ${c.location || '—'}${c.recorder ? ' · ' + c.recorder : ''}`, blob: norm(`${c.name} ${c.ip} ${c.location} ${c.recorder}`) }));
    }
    return out;
  }

  function suggest() {
    const q = (sugState.q || '').trim();
    if (!q) return closeSuggest();
    const t = tokens(q);
    const taken = new Set([...S.sel.users, ...S.sel.cameras].map(s => s.kind + ':' + s.key));
    const found = candidates().filter(c => !taken.has(c.kind + ':' + c.key) && t.every(w => c.blob.includes(w)));
    found.sort((a, b) => (b.blob.startsWith(t[0]) ? 1 : 0) - (a.blob.startsWith(t[0]) ? 1 : 0) || a.label.localeCompare(b.label, 'sr'));
    sugState.items = found.slice(0, 8);
    sugState.total = found.length;
    sugState.active = found.length ? 0 : -1;
    drawSuggest();
  }

  function drawSuggest() {
    const box = $('cu-sug');
    if (!box) return;
    const items = sugState.items || [];
    box.innerHTML = items.length
      ? items.map((it, i) => `<div class="cu-sug-item ${i === sugState.active ? 'is-active' : ''}" data-cu-pick="${i}"><i data-lucide="${it.kind === 'users' ? 'user' : 'camera'}"></i><div class="cu-sug-text"><b>${esc(it.label)}</b><span>${esc(it.sub)}</span></div></div>`).join('')
        + (sugState.total > items.length ? `<div class="cu-sug-empty">Još ${sugState.total - items.length} — nastavite da kucate</div>` : '')
      : '<div class="cu-sug-empty">Nema rezultata</div>';
    box.style.display = 'block';
    icons();
  }

  function closeSuggest() {
    const box = $('cu-sug');
    if (box) { box.style.display = 'none'; box.innerHTML = ''; }
    sugState.items = [];
    sugState.active = -1;
  }

  function pickSuggestion(i) {
    const it = (sugState.items || [])[i];
    if (!it) return;
    if (!S.sel[it.kind].some(s => s.key === it.key)) S.sel[it.kind].push({ key: it.key, label: it.label, kind: it.kind });
    sugState.q = '';
    const inp = $('cu-q');
    if (inp) { inp.value = ''; inp.focus(); }
    closeSuggest();
    renderChips();
    refresh();
  }

  /* ------------------------------ prikaz po pogledima ------------------------------ */
  function setView(v) {
    S.view = v;
    document.querySelectorAll('#cu-pills [data-cu-view]').forEach(b => b.classList.toggle('active', b.getAttribute('data-cu-view') === v));
    S.open = new Set();
    $('cu-tools').innerHTML = toolsHtml();
    renderChips();
    icons();
    refresh();
  }

  let refreshTimer = null;
  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(loadView, 120);
  }

  async function loadView() {
    const body = $('cu-body');
    if (!body) return;
    const my = ++S.pending;
    body.classList.add('is-loading');
    try {
      if (S.view === 'overview') S.overview = await api(`${API}/summary?${queryString({}, { noSel: true })}`);
      else if (S.view === 'users') S.users = (await api(`${API}/users?${queryString()}`)).items;
      else if (S.view === 'cameras') { S.cameraRows = (await api(`${API}/cameras?${queryString()}`)).items; S.cams = S.cameraRows; }
      else { S.sessions = { items: [], total: 0 }; await loadSessions(true); }
      if (my !== S.pending) return;
      render();
    } catch (err) {
      body.innerHTML = `<div class="ar-tree-empty">Greška pri učitavanju: ${esc(err.message)}</div>`;
    } finally {
      if (my === S.pending) body.classList.remove('is-loading');
    }
  }

  function render() {
    const body = $('cu-body');
    if (!body) return;
    if (S.view === 'overview') body.innerHTML = overviewHtml(S.overview);
    else if (S.view === 'users') body.innerHTML = usersHtml(S.users || []);
    else if (S.view === 'cameras') body.innerHTML = camerasHtml(S.cameraRows || []);
    else body.innerHTML = sessionsHtml();
    const p = resolvePeriod();
    $('cu-note').innerHTML = `<i data-lucide="info"></i><span>Period ${esc(p.from)}${p.from === p.to ? '' : ' – ' + esc(p.to)}. Vreme se meri dok se video zaista pušta u pregledaču (prozor pokriven drugim prozorom se računa kao gledanje; skriveni se ne računa). „Lista kamera“ su sličice koje se same puštaju u listi i podrazumevano se ne računaju. Pojedinačne sesije se čuvaju ${esc(S.meta ? S.meta.retentionDays : 90)} dana.</span>`;
    icons();
  }

  /* ---------- Pregled ---------- */
  const bar = (v, max, cls) => `<span class="cu-bar ${cls || ''}"><i style="width:${max ? Math.max(2, Math.round(v / max * 100)) : 0}%"></i></span>`;

  function overviewHtml(d) {
    if (!d) return '';
    const t = d.totals;
    const mode = (m) => (d.byMode.find(x => x.mode === m) || { seconds: 0, sessions: 0 });
    const modeTotal = d.byMode.filter(x => S.f.modes.has(x.mode)).reduce((a, x) => a + x.seconds, 0) || 1;
    const maxHour = Math.max(1, ...d.byHour);
    const maxDay = Math.max(1, ...d.byDay.map(x => x.seconds));
    const maxCam = Math.max(1, ...d.topCameras.map(x => x.seconds));
    const maxUser = Math.max(1, ...d.topUsers.map(x => x.seconds));
    return `
      <div class="cu-cards">
        <div class="cu-card"><span>Ukupno gledanje</span><b>${fmtDur(t.seconds)}</b></div>
        <div class="cu-card"><span>Sesija</span><b>${t.sessions}</b></div>
        <div class="cu-card"><span>Korisnika</span><b>${t.users}</b></div>
        <div class="cu-card"><span>Kamera gledano</span><b>${t.cameras}</b></div>
      </div>
      <div class="cu-grid2">
        <div class="cu-panel">
          <h6>Način gledanja</h6>
          ${MODES.filter(m => S.f.modes.has(m[0])).map(m => `<div class="cu-row"><span>${m[1]}</span>${bar(mode(m[0]).seconds, modeTotal, 'm-' + m[0])}<b>${fmtDur(mode(m[0]).seconds)}</b><small>${mode(m[0]).sessions} ses.</small></div>`).join('')}
        </div>
        <div class="cu-panel">
          <h6>Kada se gleda (po satu početka)</h6>
          <div class="cu-hours">${d.byHour.map((v, h) => `<div class="cu-hour" title="${pad(h)}:00 — ${fmtDur(v)}"><i style="height:${Math.max(v ? 6 : 0, Math.round(v / maxHour * 100))}%"></i><span>${h % 3 === 0 ? pad(h) : ''}</span></div>`).join('')}</div>
        </div>
      </div>
      <div class="cu-panel">
        <h6>Po danima</h6>
        ${d.byDay.length ? d.byDay.map(x => `<div class="cu-row"><span>${esc(x.day)}</span>${bar(x.seconds, maxDay)}<b>${fmtDur(x.seconds)}</b><small>${x.users} kor.</small></div>`).join('') : '<div class="ar-tree-empty">Nema zabeleženog gledanja u izabranom periodu.</div>'}
      </div>
      <div class="cu-grid2">
        <div class="cu-panel">
          <h6>Najgledanije kamere</h6>
          ${d.topCameras.length ? d.topCameras.map(c => `<div class="cu-row"><span class="cu-ellipsis" title="${esc(c.name)} · ${esc(c.location)}">${window.camLinkHtml(c.id, esc(c.name))}<small>${esc(c.location)}</small></span>${bar(c.seconds, maxCam)}<b>${fmtDur(c.seconds)}</b><small>${c.users} kor.</small></div>`).join('') : '<div class="ar-tree-empty">—</div>'}
        </div>
        <div class="cu-panel">
          <h6>Najaktivniji korisnici</h6>
          ${d.topUsers.length ? d.topUsers.map(u => `<div class="cu-row"><span class="cu-ellipsis" title="${esc(u.email)}">${esc(u.name || u.email)}</span>${bar(u.seconds, maxUser)}<b>${fmtDur(u.seconds)}</b><small>${u.cameras} kam.</small></div>`).join('') : '<div class="ar-tree-empty">—</div>'}
        </div>
      </div>`;
  }

  /* ---------- Po korisniku ---------- */
  const modeCells = (r) => `<td class="n">${r.single_sec ? fmtDur(r.single_sec) : '—'}</td><td class="n">${r.tab_sec ? fmtDur(r.tab_sec) : '—'}</td><td class="n">${r.playback_sec ? fmtDur(r.playback_sec) : '—'}</td>${S.f.modes.has('list') ? `<td class="n">${r.list_sec ? fmtDur(r.list_sec) : '—'}</td>` : ''}`;
  const modeHeads = () => `<th class="n">POJEDINAČNO</th><th class="n">TAB</th><th class="n">SNIMCI</th>${S.f.modes.has('list') ? '<th class="n">LISTA</th>' : ''}`;
  const colSpan = () => (S.f.modes.has('list') ? 8 : 7);

  function usersHtml(rows) {
    if (!rows.length) return '<div class="ar-tree-empty">Nema zabeleženog gledanja za izabrane filtere.</div>';
    return `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr><th>KORISNIK</th>${modeHeads()}<th class="n">UKUPNO</th><th class="n">SESIJA</th><th class="n">KAMERA</th><th>POSLEDNJE</th></tr></thead><tbody>${rows.map(r => {
      const key = `u:${r.key}`;
      const open = S.open.has(key);
      return `<tr><td><div class="ar-role-name" data-cu-toggle="${esc(key)}"><i data-lucide="${open ? 'chevron-down' : 'chevron-right'}"></i><span>${esc(r.name || r.email)}<div class="cu-sub">${esc(r.email)}</div></span></div></td>
        ${modeCells(r)}<td class="n"><b>${fmtDur(r.seconds)}</b></td><td class="n">${r.sessions}</td><td class="n">${r.cameras}</td><td>${fmtTime(r.last_seen)}</td></tr>
        ${open ? `<tr class="cu-detail"><td colspan="${colSpan() + 3}" data-cu-detail="${esc(key)}"><span class="text-dim text-xs">Učitavanje...</span></td></tr>` : ''}`;
    }).join('')}</tbody></table></div><div class="cu-count text-dim text-xs">Prikazano: ${rows.length} korisnika</div>`;
  }

  /* ---------- Po kameri ---------- */
  function camerasHtml(all) {
    const rows = S.cuNever ? all.filter(r => !r.seconds) : all;
    if (!rows.length) return '<div class="ar-tree-empty">Nema kamera za izabrane filtere.</div>';
    const never = all.filter(r => !r.seconds).length;
    return `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr><th>KAMERA</th><th>LOKACIJA / SNIMAČ</th>${modeHeads()}<th class="n">UKUPNO</th><th class="n">KORISNIKA</th><th>POSLEDNJE</th></tr></thead><tbody>${rows.map(r => {
      const key = `c:${r.id}`;
      const open = S.open.has(key);
      return `<tr class="${r.seconds ? '' : 'cu-never'}"><td><div class="ar-role-name" data-cu-toggle="${esc(key)}"><i data-lucide="${open ? 'chevron-down' : 'chevron-right'}"></i><span>${window.camLinkHtml(r.id, esc(r.name))}<div class="cu-sub">${esc(r.ip)}</div></span></div></td>
        <td>${esc(r.location || '—')}<div class="cu-sub">${esc(r.recorder)}</div></td>${modeCells(r)}
        <td class="n">${r.seconds ? `<b>${fmtDur(r.seconds)}</b>` : '<span class="ar-tag ar-tag-warn">niko ne gleda</span>'}</td><td class="n">${r.users}</td><td>${fmtTime(r.last_seen)}</td></tr>
        ${open ? `<tr class="cu-detail"><td colspan="${colSpan() + 3}" data-cu-detail="${esc(key)}"><span class="text-dim text-xs">Učitavanje...</span></td></tr>` : ''}`;
    }).join('')}</tbody></table></div><div class="cu-count text-dim text-xs">Prikazano: ${rows.length} od ${all.length} kamera · bez gledanja u periodu: ${never}</div>`;
  }

  async function toggleRow(key) {
    if (S.open.has(key)) S.open.delete(key); else S.open.add(key);
    render();
    if (!S.open.has(key)) return;
    const cell = document.querySelector(`[data-cu-detail="${CSS.escape(key)}"]`);
    if (!cell) return;
    try {
      if (key.startsWith('u:')) {
        const d = await api(`${API}/users/detail?${queryString({ key: key.slice(2) }, { noSel: true })}`);
        cell.innerHTML = `<div class="cu-grid2">
          <div><h6>Kamere</h6>${table(['KAMERA', 'POJEDINAČNO', 'TAB', 'SNIMCI', 'UKUPNO', 'SESIJA'], d.cameras.map(c => [`${window.camLinkHtml(c.id, esc(c.name))}<div class="cu-sub">${esc(c.location)}</div>`, fmtDur(c.single_sec), fmtDur(c.tab_sec), fmtDur(c.playback_sec), `<b>${fmtDur(c.seconds)}</b>`, c.sessions]))}</div>
          <div><h6>Po danima</h6>${table(['DAN', 'UKUPNO', 'SESIJA', 'KAMERA'], d.days.map(x => [esc(x.day), `<b>${fmtDur(x.seconds)}</b>`, x.sessions, x.cameras]))}</div></div>
          <div class="cu-linkrow"><button type="button" class="btn-dark-outline-sm" data-cu-goto-sessions="${esc(key.slice(2))}"><i data-lucide="list"></i><span>Sve sesije ovog korisnika</span></button></div>`;
      } else {
        const d = await api(`${API}/cameras/detail?${queryString({ id: key.slice(2) }, { noSel: true })}`);
        cell.innerHTML = `<div class="cu-grid2">
          <div><h6>Korisnici</h6>${table(['KORISNIK', 'POJEDINAČNO', 'TAB', 'SNIMCI', 'UKUPNO', 'SESIJA'], d.users.map(u => [`${esc(u.name || u.email)}<div class="cu-sub">${esc(u.email)}</div>`, fmtDur(u.single_sec), fmtDur(u.tab_sec), fmtDur(u.playback_sec), `<b>${fmtDur(u.seconds)}</b>`, u.sessions]))}</div>
          <div><h6>Po danima</h6>${table(['DAN', 'UKUPNO', 'SESIJA', 'KORISNIKA'], d.days.map(x => [esc(x.day), `<b>${fmtDur(x.seconds)}</b>`, x.sessions, x.users]))}</div></div>`;
      }
      icons();
    } catch (err) {
      cell.innerHTML = `<span class="text-dim text-xs">Greška: ${esc(err.message)}</span>`;
    }
  }

  function table(heads, rows) {
    if (!rows.length) return '<div class="text-dim text-xs">Nema podataka.</div>';
    return `<table class="cu-mini"><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }

  /* ---------- Dnevnik sesija ---------- */
  async function loadSessions(reset) {
    const offset = reset ? 0 : S.sessions.items.length;
    const d = await api(`${API}/sessions?${queryString({ limit: PAGE, offset })}`);
    S.sessions = { total: d.total, items: reset ? d.items : S.sessions.items.concat(d.items) };
    if (!reset) render();
  }

  function sessionsHtml() {
    const { items, total } = S.sessions;
    if (!items.length) return '<div class="ar-tree-empty">Nema sesija za izabrane filtere.</div>';
    return `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr><th>KORISNIK</th><th>KAMERA</th><th>NAČIN</th><th>IZVOR</th><th>POČETAK</th><th>KRAJ</th><th class="n">TRAJANJE</th></tr></thead><tbody>${items.map(s => `
      <tr><td>${esc(s.user_name || s.user_email)}<div class="cu-sub">${esc(s.client_ip || '')}</div></td>
      <td>${window.camLinkHtml(s.camera_id, esc(s.camera_name))}<div class="cu-sub">${esc(s.location)}${s.recorder ? ' · ' + esc(s.recorder) : ''}</div></td>
      <td><span class="cu-modetag m-${esc(s.mode)}">${esc(MODE_LABEL[s.mode] || s.mode)}</span>${s.quality === 'main' ? ' <span class="cu-sub">HD</span>' : ''}</td>
      <td class="cu-src">${esc(s.source || '—')}</td><td>${fmtTime(s.started_at)}</td>
      <td>${s.ended_at ? fmtHm(s.ended_at) : '<span class="cu-live-tag">uživo</span>'}</td><td class="n"><b>${fmtDur(s.duration_sec)}</b></td></tr>`).join('')}</tbody></table></div>
      <div class="cu-count text-dim text-xs">Prikazano: ${items.length} od ${total} sesija ${items.length < total ? '<button type="button" class="btn-dark-outline-sm" data-cu-more style="margin-left:10px;"><span>Učitaj još</span></button>' : ''}</div>`;
  }

  /* ------------------------------ uživo ------------------------------ */
  async function loadLive() {
    const tab = $('tab-cctv_usage');
    if (!tab || !tab.classList.contains('active') || document.hidden) return;
    try {
      const d = await api(`${API}/live`);
      S.live.users = d.users; S.live.cameras = d.cameras; S.live.sessions = d.sessions;
      const el = $('cu-live-text');
      if (el) el.innerHTML = d.sessions.length
        ? `<b>${d.users}</b> ${d.users === 1 ? 'korisnik gleda' : 'korisnika gleda'} · <b>${d.cameras}</b> ${d.cameras === 1 ? 'kameru' : 'kamera'} · ${d.sessions.length} ${d.sessions.length === 1 ? 'sesija' : 'sesija'} uživo`
        : 'Trenutno niko ne gleda kamere';
      const btn = $('cu-live');
      if (btn) btn.classList.toggle('is-idle', !d.sessions.length);
      if ($('cu-live-modal') && $('cu-live-modal').style.display !== 'none') renderLiveModal();
    } catch (e) { /* sledeće osvežavanje */ }
  }

  function startLive() {
    loadLive();
    if (!S.liveTimer) S.liveTimer = setInterval(loadLive, LIVE_MS);
  }

  function liveModal() {
    let m = $('cu-live-modal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'cu-live-modal';
    m.className = 'modal-overlay';
    m.style.display = 'none';
    m.innerHTML = `
      <div class="modal-window modal-glass eq-modal-window" style="max-width: 900px; width: 96vw;">
        <div class="modal-header">
          <div class="modal-title-wrap">
            <div class="modal-icon-circle" style="background: rgba(239, 68, 68, 0.15); color: #f87171;"><i data-lucide="radio"></i></div>
            <div><h3 class="modal-title">Ko trenutno gleda</h3><p class="modal-subtitle" id="cu-live-sub"></p></div>
          </div>
          <button class="modal-close-icon" type="button" title="Zatvori"><i data-lucide="x"></i></button>
        </div>
        <div class="modal-body-content" style="padding: 14px 22px; max-height: 66vh; overflow-y: auto;">
          <div class="cu-live-tools">
            <div class="cu-modes"><button type="button" class="cu-mode on" data-live-group="user">Po korisniku</button><button type="button" class="cu-mode" data-live-group="camera">Po kameri</button></div>
            <input type="text" id="cu-live-q" class="glass-input" placeholder="Pretraga..." style="max-width: 260px;" autocomplete="off">
          </div>
          <div id="cu-live-list"></div>
        </div>
        <div class="modal-bottom-actions"><button type="button" class="btn-dark-outline-sm btn-modal-cancel"><span>Zatvori</span></button></div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', (e) => {
      const g = e.target.closest('[data-live-group]');
      if (g) {
        S.live.group = g.getAttribute('data-live-group');
        m.querySelectorAll('[data-live-group]').forEach(b => b.classList.toggle('on', b === g));
        renderLiveModal();
      }
    });
    m.querySelector('#cu-live-q').addEventListener('input', (e) => { S.live.q = e.target.value; renderLiveModal(); });
    return m;
  }

  function openLive() {
    const m = liveModal();
    m.classList.remove('modal-closing');
    m.style.display = 'flex';
    renderLiveModal();
    loadLive();
  }

  function renderLiveModal() {
    const host = $('cu-live-list');
    if (!host) return;
    const q = tokens(S.live.q);
    const list = S.live.sessions.filter(s => !q.length || q.every(w => norm(`${s.userName} ${s.userEmail} ${s.cameraName} ${s.location} ${s.source}`).includes(w)));
    $('cu-live-sub').textContent = `${S.live.users} korisnika · ${S.live.cameras} kamera · ${S.live.sessions.length} sesija (osvežava se na ${LIVE_MS / 1000} s)`;
    if (!list.length) { host.innerHTML = '<div class="ar-tree-empty">Trenutno niko ne gleda kamere.</div>'; return; }
    const byUser = S.live.group === 'user';
    const groups = new Map();
    list.forEach(s => {
      const k = byUser ? s.userKey : s.cameraIp;
      if (!groups.has(k)) groups.set(k, { headHtml: byUser ? esc(s.userName) : window.camLinkHtml(s.cameraId, esc(s.cameraName)), sub: byUser ? s.userEmail : `${s.location}${s.recorder ? ' · ' + s.recorder : ''}`, items: [] });
      groups.get(k).items.push(s);
    });
    host.innerHTML = [...groups.values()].sort((a, b) => b.items.length - a.items.length).map(g => `
      <div class="cu-lgroup"><div class="cu-lhead"><b>${g.headHtml}</b><span>${esc(g.sub)}</span><em>${g.items.length}</em></div>
      ${g.items.map(s => `<div class="cu-lrow"><span class="cu-modetag m-${esc(s.mode)}">${esc(MODE_LABEL[s.mode] || s.mode)}</span>
        <span class="cu-lmain">${byUser ? window.camLinkHtml(s.cameraId, esc(s.cameraName)) : esc(s.userName)}<small>${esc(byUser ? s.location : s.userEmail)}</small></span>
        <span class="cu-lsrc">${esc(s.source || '')}${s.quality === 'main' ? ' · HD' : ''}</span><span class="cu-ltime">od ${fmtHm(s.startedAt)} · ${fmtDur(s.seconds)}</span></div>`).join('')}</div>`).join('');
  }

  /* ------------------------------ izvoz ------------------------------ */
  async function exportExcel() {
    const btn = document.querySelector('[data-cu-export]');
    if (btn) btn.disabled = true;
    try {
      const body = { view: S.view, filters: filterTexts(), query: queryString({}, {}) };
      if (S.view === 'users') body.keys = (S.users || []).map(r => r.key);
      if (S.view === 'cameras') body.keys = (S.cameraRows || []).filter(r => !S.cuNever || !r.seconds).map(r => r.id);
      const res = await fetch(`${API}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Izvoz nije uspeo'); }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const name = (/filename="([^"]+)"/.exec(disp) || [])[1] || 'Unipromet_Koriscenje_kamera.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('Izvoz u Excel je gotov.', 'success');
    } catch (err) {
      notify(`Izvoz nije uspeo: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ------------------------------ pokretanje ------------------------------ */
  function fillSelects() {
    const fill = (id, list, first) => {
      const el = $(id);
      if (!el) return;
      const cur = el.value;
      el.innerHTML = `<option value="">${first}</option>` + list.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
      el.value = list.includes(cur) ? cur : '';
    };
    fill('cu-location', S.meta ? S.meta.locations : [], 'Sve lokacije');
    fill('cu-recorder', S.meta ? S.meta.recorders : [], 'Svi snimači');
  }

  async function onTabActivated() {
    shell();
    if (!S.ready) {
      S.ready = true;
      try {
        S.meta = await api(`${API}/meta`);
        fillSelects();
        const cams = await api(`${API}/cameras?${queryString({}, { noSel: true })}`);
        S.cams = cams.items;
      } catch (err) {
        $('cu-body').innerHTML = `<div class="ar-tree-empty">Pregled nije dostupan: ${esc(err.message)}</div>`;
        return;
      }
      setView('overview');
    } else {
      refresh();
    }
    startLive();
  }

  document.addEventListener('click', (e) => {
    const go = e.target.closest('[data-cu-goto-sessions]');
    if (!go) return;
    const key = go.getAttribute('data-cu-goto-sessions');
    const u = (S.meta && S.meta.users.find(x => x.key === key)) || { key, name: key };
    S.sel = { users: [{ key, label: u.name || u.email || key, kind: 'users' }], cameras: [] };
    setView('sessions');
  });

  window.CameraUsageModule = { onTabActivated };
})();
